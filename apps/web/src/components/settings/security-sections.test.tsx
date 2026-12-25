import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestQueryClient } from "@/test/factories";
import { queryFixtures } from "@/test/query-fixtures";
import { renderWithProviders, type RenderWithProvidersOptions } from "@/test/render";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager } from "@tanstack/react-query";
import { createStore } from "jotai";
import { authErrorAtom, authPendingAtom } from "@/atoms/auth";
import { linkedAccountsQueryKey } from "@/atoms/linked-accounts";
import { passkeysQueryKey } from "@/atoms/passkey";
import {
  twoFactorPanelAtom,
  twoFactorSecretCopiedAtom,
  twoFactorSecretShownAtom,
  twoFactorSetupAtom,
} from "@/atoms/two-factor";
import { authClient } from "@/lib/auth-client";
import { PasskeySection } from "@/components/settings/passkey-section";
import { TwoFactorSection } from "@/components/settings/two-factor-section";
import { m } from "@/paraglide/messages.js";

// Fixture passphrase for the two-factor confirmations — referenced by name so
// no credential-shaped literal sits on a password field.
const ACCOUNT_PASSPHRASE = "account-password";

beforeEach(() => {
  vi.clearAllMocks();
});

/** The two-factor card of an account that signs in with a password. */
function renderTwoFactorSection(options: Omit<RenderWithProvidersOptions, "queryClient">) {
  const queryClient = createTestQueryClient();
  queryClient.setQueryData(linkedAccountsQueryKey, [{ providerId: "credential" }]);
  return renderWithProviders(<TwoFactorSection />, { ...options, queryClient });
}

describe("TwoFactorSection", () => {
  // Wave 9C: a provider sign-up has no password, so the form it was given could only fail.
  it("explains that a password comes first to an account without one", async () => {
    let answer!: () => void;
    vi.mocked(authClient.listAccounts).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ data: [{ providerId: "google" }], error: null });
        }),
    );
    await renderWithProviders(<TwoFactorSection />, { signedInAs: true });

    // Not known yet: no button that would then be taken away.
    expect(screen.queryByRole("button")).not.toBeInTheDocument();

    act(() => answer());
    expect(
      await screen.findByText(m.twofa_needs_password({ link: m.auth_forgot_password_link() })),
    ).toBeVisible();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("still offers two-factor when the sign-in methods could not be loaded", async () => {
    const queryClient = createTestQueryClient();
    await queryFixtures(queryClient).query.error(linkedAccountsQueryKey, new Error("offline"));
    await renderWithProviders(<TwoFactorSection />, { queryClient, signedInAs: true });

    expect(screen.getByRole("button", { name: m.twofa_enable() })).toBeEnabled();
  });

  it("runs the password, QR/backup-code, and TOTP verification steps", async () => {
    vi.mocked(authClient.twoFactor.enable).mockResolvedValueOnce({
      data: {
        method: "totp",
        totpURI: "otpauth://totp/MyTuums:alex",
        backupCodes: ["backup-one", "backup-two"],
      },
      error: null,
    });
    const store = createStore();
    await renderTwoFactorSection({ store, signedInAs: true });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: m.twofa_enable() }));
    await user.type(screen.getByLabelText(m.auth_field_password()), ACCOUNT_PASSPHRASE);
    await user.click(screen.getByRole("button", { name: m.twofa_enable() }));

    expect(authClient.twoFactor.enable).toHaveBeenCalledWith({ password: ACCOUNT_PASSPHRASE });
    expect(await screen.findByText("backup-one")).toBeInTheDocument();
    expect(screen.getByText("backup-two")).toBeInTheDocument();
    await user.type(screen.getByLabelText(m.twofa_field_code()), "123456");
    await user.click(screen.getByRole("button", { name: m.twofa_confirm() }));

    await waitFor(() =>
      expect(authClient.twoFactor.verifyTotp).toHaveBeenCalledWith({
        code: "123456",
        trustDevice: false,
      }),
    );
    expect(store.get(twoFactorPanelAtom)).toBe("idle");
    expect(store.get(twoFactorSetupAtom)).toBeNull();
  });

  it("stays on the password step, with the error and no secret, when enabling is refused", async () => {
    vi.mocked(authClient.twoFactor.enable).mockResolvedValueOnce({
      data: null,
      error: { message: "Invalid password" },
    });
    const store = createStore();
    await renderTwoFactorSection({ store, signedInAs: true });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: m.twofa_enable() }));
    await user.type(screen.getByLabelText(m.auth_field_password()), "wrong-password");
    await user.click(screen.getByRole("button", { name: m.twofa_enable() }));

    // The settings page shows this in its shared banner.
    await waitFor(() => expect(store.get(authErrorAtom)).toBe("Invalid password"));
    expect(store.get(twoFactorPanelAtom)).toBe("enable");
    expect(store.get(twoFactorSetupAtom)).toBeNull();
  });

  it("disables two-factor with the current password", async () => {
    const store = createStore();
    await renderTwoFactorSection({
      store,
      signedInAs: { twoFactorEnabled: true },
    });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: m.twofa_disable() }));
    await user.type(screen.getByLabelText(m.auth_field_password()), ACCOUNT_PASSPHRASE);
    await user.click(screen.getByRole("button", { name: m.twofa_disable() }));

    await waitFor(() =>
      expect(authClient.twoFactor.disable).toHaveBeenCalledWith({ password: ACCOUNT_PASSPHRASE }),
    );
    expect(store.get(twoFactorPanelAtom)).toBe("idle");
  });

  it("discards the generated secret on cancel and disables action controls while pending", async () => {
    vi.mocked(authClient.twoFactor.enable).mockResolvedValueOnce({
      data: { method: "totp", totpURI: "otpauth://secret", backupCodes: ["one-time-code"] },
      error: null,
    });
    const store = createStore();
    await renderTwoFactorSection({ store, signedInAs: true });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: m.twofa_enable() }));
    await user.type(screen.getByLabelText(m.auth_field_password()), ACCOUNT_PASSPHRASE);
    await user.click(screen.getByRole("button", { name: m.twofa_enable() }));
    expect(await screen.findByText("one-time-code")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: m.common_cancel() }));
    expect(store.get(twoFactorPanelAtom)).toBe("idle");
    expect(store.get(twoFactorSetupAtom)).toBeNull();

    act(() => store.set(authPendingAtom, true));
    expect(screen.getByRole("button", { name: m.twofa_enable() })).toBeDisabled();
  });
});

/**
 * The enrolment fallbacks from issue #169: password-manager autofill on the
 * re-authentication field, and manual entry of the TOTP secret for anyone who
 * cannot scan the QR code.
 */
describe("TwoFactorSection — enrolment fallbacks (issue #169)", () => {
  /** A real enrolment URI — the fallback derives its key from the `secret` param. */
  const TOTP_URI = "otpauth://totp/MyTuums:alex@example.com?secret=JBSWY3DPEHPK3PXP&issuer=MyTuums";

  /**
   * Installs a clipboard stub. jsdom defines `navigator.clipboard` as a
   * getter-only property, so it cannot be assigned to — `defineProperty` is
   * the only way to substitute it, and each test restores nothing because
   * every test installs its own before use.
   */
  function stubClipboard(writeText: () => Promise<void>) {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
      writable: true,
    });
    return writeText;
  }

  async function reachSetupPanel(store: ReturnType<typeof createStore>) {
    vi.mocked(authClient.twoFactor.enable).mockResolvedValueOnce({
      data: { method: "totp", totpURI: TOTP_URI, backupCodes: ["backup-one"] },
      error: null,
    });
    await renderTwoFactorSection({ store, signedInAs: true });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: m.twofa_enable() }));
    await user.type(screen.getByLabelText(m.auth_field_password()), ACCOUNT_PASSPHRASE);
    await user.click(screen.getByRole("button", { name: m.twofa_enable() }));
    expect(await screen.findByText("backup-one")).toBeInTheDocument();
    return user;
  }

  it("gives the re-authentication field the semantics a password manager matches on", async () => {
    await renderTwoFactorSection({ store: createStore(), signedInAs: true });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: m.twofa_enable() }));

    const field = screen.getByLabelText(m.auth_field_password());
    // Still a real password input — the value must never render as plain text.
    expect(field).toHaveAttribute("type", "password");
    expect(field).toHaveAttribute("autocomplete", "current-password");
    // The `name` is the half that was missing: managers key their heuristics
    // off the submitted field name, not `autocomplete` alone.
    expect(field).toHaveAttribute("name", "current-password");

    // An autofill entry is a (username, password) pair, so the form has to
    // carry an identity for the saved credential to match against. Hidden from
    // assistive tech and not focusable — it exists for the browser only.
    const username = document.querySelector('input[autocomplete="username"]');
    expect(username).not.toBeNull();
    expect(username).toHaveAttribute("readonly");
    expect(username).toHaveAttribute("aria-hidden", "true");
  });

  it("keeps the secret hidden until asked, then reveals and copies it", async () => {
    const store = createStore();
    const user = await reachSetupPanel(store);

    // Collapsed by default: the secret is the second factor, and most people
    // scanned the QR code and never need it on screen.
    expect(screen.queryByText(m.twofa_secret_key())).not.toBeInTheDocument();
    expect(screen.queryByText(/JBSW/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: m.twofa_cannot_scan() }));

    // Grouped into blocks of four so it can be typed without losing your place.
    expect(screen.getByText("JBSW Y3DP EHPK 3PXP")).toBeInTheDocument();

    const writeText = stubClipboard(vi.fn(() => Promise.resolve()));
    await user.click(screen.getByRole("button", { name: m.twofa_copy_secret() }));

    // The UNformatted value is copied — nothing depends on the authenticator
    // app stripping the display whitespace.
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("JBSWY3DPEHPK3PXP"));
    expect(
      await screen.findByRole("button", { name: m.twofa_secret_copied() }),
    ).toBeInTheDocument();
  });

  it("leaves the revealed key on screen when the clipboard is unavailable", async () => {
    const store = createStore();
    const user = await reachSetupPanel(store);
    await user.click(screen.getByRole("button", { name: m.twofa_cannot_scan() }));

    // Denied permission, plain HTTP, or an embedded webview. The step must
    // degrade to "select it yourself", not break.
    stubClipboard(vi.fn(() => Promise.reject(new Error("denied"))));
    await user.click(screen.getByRole("button", { name: m.twofa_copy_secret() }));

    await waitFor(() => expect(store.get(twoFactorSecretCopiedAtom)).toBe(false));
    expect(screen.getByText("JBSW Y3DP EHPK 3PXP")).toBeInTheDocument();
    // No false confirmation that it was copied.
    expect(screen.queryByRole("button", { name: m.twofa_secret_copied() })).not.toBeInTheDocument();
  });

  it("re-collapses the fallback when enrolment is left, discarding the secret with it", async () => {
    const store = createStore();
    const user = await reachSetupPanel(store);
    await user.click(screen.getByRole("button", { name: m.twofa_cannot_scan() }));
    expect(store.get(twoFactorSecretShownAtom)).toBe(true);

    await user.click(screen.getByRole("button", { name: m.common_cancel() }));

    // A revealed secret must not survive leaving the step — and the secret
    // itself goes with it, as it did before this fallback existed.
    expect(store.get(twoFactorSecretShownAtom)).toBe(false);
    expect(store.get(twoFactorSetupAtom)).toBeNull();
  });

  it("offers no fallback when the URI carries no secret to show", async () => {
    vi.mocked(authClient.twoFactor.enable).mockResolvedValueOnce({
      data: { method: "totp", totpURI: "otpauth://secret", backupCodes: ["backup-one"] },
      error: null,
    });
    const store = createStore();
    await renderTwoFactorSection({ store, signedInAs: true });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: m.twofa_enable() }));
    await user.type(screen.getByLabelText(m.auth_field_password()), ACCOUNT_PASSPHRASE);
    await user.click(screen.getByRole("button", { name: m.twofa_enable() }));
    expect(await screen.findByText("backup-one")).toBeInTheDocument();

    // Offering an empty key to type in would be worse than offering nothing.
    expect(screen.queryByRole("button", { name: m.twofa_cannot_scan() })).not.toBeInTheDocument();
  });
});

describe("PasskeySection", () => {
  it("renders loading, empty, and populated list states", async () => {
    const loadingClient = createTestQueryClient();
    queryFixtures(loadingClient).query.loading(passkeysQueryKey);
    const loading = await renderWithProviders(<PasskeySection />, {
      queryClient: loadingClient,
      signedInAs: true,
    });
    expect(screen.getByText(m.passkey_loading())).toBeInTheDocument();
    loading.unmount();

    const emptyClient = createTestQueryClient();
    emptyClient.setQueryData(passkeysQueryKey, []);
    const empty = await renderWithProviders(<PasskeySection />, {
      queryClient: emptyClient,
      signedInAs: true,
    });
    expect(screen.getByText(m.passkey_empty())).toBeInTheDocument();
    empty.unmount();

    const listClient = createTestQueryClient();
    listClient.setQueryData(passkeysQueryKey, [
      { id: "key-1", name: "Laptop" },
      { id: "key-2", name: null },
    ]);
    await renderWithProviders(<PasskeySection />, { queryClient: listClient, signedInAs: true });
    expect(screen.getByText("Laptop")).toBeInTheDocument();
    expect(screen.getByText(m.passkey_unnamed())).toBeInTheDocument();
  });

  it("trims an added passkey name and clears the input after success", async () => {
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(passkeysQueryKey, []);
    await renderWithProviders(<PasskeySection />, { queryClient, signedInAs: true });
    const user = userEvent.setup();
    const input = screen.getByLabelText(m.passkey_name_label());

    await user.type(input, "  Desk key  ");
    await user.click(screen.getByRole("button", { name: m.passkey_add() }));

    await waitFor(() =>
      expect(authClient.passkey.addPasskey).toHaveBeenCalledWith({ name: "Desk key" }),
    );
    expect(input).toHaveValue("");
  });

  it("supports rename cancellation, trimmed rename, and exact deletion", async () => {
    vi.mocked(authClient.passkey.listUserPasskeys).mockResolvedValue({
      data: [{ id: "key-1", name: "Laptop" }],
      error: null,
    });
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(passkeysQueryKey, [{ id: "key-1", name: "Laptop" }]);
    await renderWithProviders(<PasskeySection />, { queryClient, signedInAs: true });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: m.passkey_rename() }));
    expect(screen.getAllByLabelText(m.passkey_name_label())[0]).toHaveValue("Laptop");
    await user.click(screen.getByRole("button", { name: m.common_cancel() }));
    expect(authClient.passkey.updatePasskey).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: m.passkey_rename() }));
    const draft = screen.getAllByLabelText(m.passkey_name_label())[0];
    await user.clear(draft);
    await user.type(draft, "  Travel key  ");
    await user.click(screen.getByRole("button", { name: m.common_save() }));
    await waitFor(() =>
      expect(authClient.passkey.updatePasskey).toHaveBeenCalledWith({
        id: "key-1",
        name: "Travel key",
      }),
    );

    await user.click(
      screen.getByRole("button", { name: m.passkey_delete_label({ name: "Laptop" }) }),
    );
    await user.click(screen.getByRole("button", { name: m.passkey_delete_submit() }));
    await waitFor(() =>
      expect(authClient.passkey.deletePasskey).toHaveBeenCalledWith({ id: "key-1" }),
    );
  });

  const deleteRefused = {
    data: null,
    error: { message: "Passkey not found", status: 404, statusText: "Not Found" },
  };

  /** Opens the question on the only passkey; returns the button that asked and the one that answers. */
  async function openDeleteDialog(user: ReturnType<typeof userEvent.setup>) {
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(passkeysQueryKey, [{ id: "key-1", name: "Laptop" }]);
    await renderWithProviders(<PasskeySection />, { queryClient, signedInAs: true });
    const opener = screen.getByRole("button", { name: m.passkey_delete_label({ name: "Laptop" }) });
    await user.click(opener);
    return {
      opener,
      dialog: screen.getByRole("dialog", { name: m.passkey_delete_title({ name: "Laptop" }) }),
      submit: screen.getByRole("button", { name: m.passkey_delete_submit() }),
    };
  }

  // Wave 9C: one press on the bin deleted a passkey, with no way back.
  it("asks before deleting a passkey, and can be retried when the server refuses", async () => {
    vi.mocked(authClient.passkey.deletePasskey).mockResolvedValueOnce(deleteRefused);
    vi.mocked(authClient.passkey.listUserPasskeys).mockResolvedValue({ data: [], error: null });
    const user = userEvent.setup();
    const { opener, dialog } = await openDeleteDialog(user);

    await user.keyboard("{Escape}");
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(authClient.passkey.deletePasskey).not.toHaveBeenCalled();
    await waitFor(() => expect(opener).toHaveFocus());

    await user.click(opener);
    const submit = screen.getByRole("button", { name: m.passkey_delete_submit() });
    await user.click(submit);
    expect(await screen.findByRole("alert")).toHaveTextContent("Passkey not found");
    expect(submit).toHaveFocus();

    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(await screen.findByText(m.passkey_empty())).toBeInTheDocument();
    // The button that asked left with its row.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: m.passkey_add() })).toHaveFocus(),
    );
  });

  it("holds the question open for the server's answer, but not for the network", async () => {
    let answer!: () => void;
    vi.mocked(authClient.passkey.deletePasskey).mockImplementationOnce(
      () => new Promise((resolve) => (answer = () => resolve(deleteRefused))),
    );
    const user = userEvent.setup();
    const { dialog, submit } = await openDeleteDialog(user);

    await user.click(submit);
    await waitFor(() => expect(authClient.passkey.deletePasskey).toHaveBeenCalledOnce());
    await user.keyboard("{Escape}");
    expect(dialog).toBeInTheDocument();
    act(() => answer());
    expect(await screen.findByRole("alert")).toHaveTextContent("Passkey not found");

    onlineManager.setOnline(false);
    try {
      await user.click(submit);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      expect(authClient.passkey.deletePasskey).toHaveBeenCalledOnce();
    } finally {
      act(() => onlineManager.setOnline(true));
    }
    await waitFor(() => expect(authClient.passkey.deletePasskey).toHaveBeenCalledTimes(2));
  });

  it("keeps the rename editor and the typed name open when the rename fails", async () => {
    vi.mocked(authClient.passkey.updatePasskey).mockResolvedValueOnce({
      data: null,
      error: { message: "Could not rename.", status: 500, statusText: "Error" },
    });
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(passkeysQueryKey, [{ id: "key-1", name: "Laptop" }]);
    await renderWithProviders(<PasskeySection />, { queryClient, signedInAs: true });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: m.passkey_rename() }));
    const draft = screen.getAllByLabelText(m.passkey_name_label())[0];
    await user.clear(draft);
    await user.type(draft, "Travel key");
    await user.click(screen.getByRole("button", { name: m.common_save() }));

    await waitFor(() => expect(authClient.passkey.updatePasskey).toHaveBeenCalled());
    expect(screen.getAllByLabelText(m.passkey_name_label())[0]).toHaveValue("Travel key");
    expect(screen.getByRole("button", { name: m.common_save() })).toBeInTheDocument();
  });

  it("locks add, rename-save, and delete requests while another action is pending", async () => {
    const store = createStore();
    store.set(authPendingAtom, true);
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(passkeysQueryKey, [{ id: "key-1", name: "Laptop" }]);
    await renderWithProviders(<PasskeySection />, { store, queryClient, signedInAs: true });
    const user = userEvent.setup();

    expect(screen.getByRole("button", { name: m.passkey_add() })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: m.passkey_delete_label({ name: "Laptop" }) }),
    ).toBeDisabled();
    await user.click(screen.getByRole("button", { name: m.passkey_rename() }));
    expect(screen.getByRole("button", { name: m.common_save() })).toBeDisabled();
  });
});
