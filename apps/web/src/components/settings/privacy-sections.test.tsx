import { beforeEach, describe, expect, it, vi } from "vitest";
import { setTestSession, setTestSocialProviders, signedInSession } from "@/test/auth-fixture";
import { createTestQueryClient } from "@/test/factories";
import { queryFixtures } from "@/test/query-fixtures";
import { renderWithProviders } from "@/test/render";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore } from "jotai";
import { authPendingAtom } from "@/atoms/auth";
import { sessionAtom } from "@/atoms/session";
import { linkedAccountsQueryKey } from "@/atoms/linked-accounts";
import { authClient } from "@/lib/auth-client";
import type { BlockedUser } from "@/lib/api-types";
import { blockedUsersQueryOptions } from "@/lib/query-definitions";
import { BlockedUsersSection } from "@/components/settings/blocked-users-section";
import { LinkedAccountsSection } from "@/components/settings/linked-accounts-section";
import { m } from "@/paraglide/messages.js";
import { installModerationRest, moderationApi } from "@/test/moderation-rest";

installModerationRest();

function makeBlockedUser(overrides: Partial<BlockedUser> & { id: string }): BlockedUser {
  return {
    name: "Blocked Person",
    username: "blocked",
    displayUsername: "blocked",
    image: null,
    bio: null,
    bannerImage: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    isPrivate: false,
    blockedAt: new Date("2026-02-01T00:00:00.000Z"),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("LinkedAccountsSection", () => {
  it("is absent when this build has no configured social providers", async () => {
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(linkedAccountsQueryKey, []);
    await renderWithProviders(<LinkedAccountsSection />, { queryClient, signedInAs: true });

    expect(
      screen.queryByRole("heading", { name: m.settings_linked_title() }),
    ).not.toBeInTheDocument();
  });

  it("shows the provider loading state", async () => {
    setTestSocialProviders([{ id: "google", label: "Google" }]);
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).query.loading(linkedAccountsQueryKey);
    await renderWithProviders(<LinkedAccountsSection />, { queryClient, signedInAs: true });

    expect(screen.getByText(m.settings_linked_loading())).toBeInTheDocument();
  });

  it("links with an absolute settings callback and unlinks the exact account", async () => {
    setTestSocialProviders([
      { id: "google", label: "Google" },
      { id: "discord", label: "Discord" },
    ]);
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(linkedAccountsQueryKey, [
      { id: "row-credential", providerId: "credential", accountId: "credential-1" },
      { id: "row-google", providerId: "google", accountId: "google-1" },
    ]);
    await renderWithProviders(<LinkedAccountsSection />, { queryClient, signedInAs: true });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Link Discord" }));
    expect(authClient.linkSocial).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "discord" }),
    );

    await user.click(screen.getByRole("button", { name: "Unlink Google" }));
    await waitFor(() =>
      expect(authClient.unlinkAccount).toHaveBeenCalledWith({ accountId: "row-google" }),
    );
  });

  it("locks the last sign-in method and suppresses every provider action while busy", async () => {
    setTestSocialProviders([{ id: "google", label: "Google" }]);
    const lastClient = createTestQueryClient();
    lastClient.setQueryData(linkedAccountsQueryKey, [
      { providerId: "google", accountId: "google-1" },
    ]);
    const last = await renderWithProviders(<LinkedAccountsSection />, {
      queryClient: lastClient,
      signedInAs: true,
    });
    const unlink = screen.getByRole("button", { name: "Unlink Google" });
    expect(unlink).toBeDisabled();
    expect(unlink).toHaveAttribute("title", m.settings_linked_last_method());
    last.unmount();

    setTestSocialProviders([
      { id: "google", label: "Google" },
      { id: "discord", label: "Discord" },
    ]);
    const store = createStore();
    store.set(authPendingAtom, true);
    const busyClient = createTestQueryClient();
    busyClient.setQueryData(linkedAccountsQueryKey, [
      { providerId: "credential", accountId: "credential-1" },
      { providerId: "google", accountId: "google-1" },
    ]);
    await renderWithProviders(<LinkedAccountsSection />, {
      store,
      queryClient: busyClient,
      signedInAs: true,
    });
    expect(screen.getByRole("button", { name: "Link Discord" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Unlink Google" })).toBeDisabled();
  });
});

describe("BlockedUsersSection", () => {
  // The blocked list stays idle until the session is ready (issue #353) — a
  // store pre-seeded with the driven session, so each render mounts
  // already-enabled and observes the seeded cache instead of a skeleton.
  function readyStore() {
    const session = signedInSession();
    setTestSession(session);
    const store = createStore();
    // SAFETY: the complete session the fake store holds — the settings
    // atoms read only whether the viewer may fire, never the store identity.
    store.set(sessionAtom, session as never);
    return store;
  }

  it("renders loading, a retryable error, and the empty result", async () => {
    const loadingClient = createTestQueryClient();
    queryFixtures(loadingClient).query.loading(blockedUsersQueryOptions().queryKey);
    const loading = await renderWithProviders(<BlockedUsersSection />, {
      queryClient: loadingClient,
      store: readyStore(),
      signedInAs: true,
    });
    expect(screen.getByText(m.settings_blocked_loading())).toBeInTheDocument();
    loading.unmount();

    moderationApi.listBlocked.mockResolvedValueOnce({ items: [] });
    const errorClient = createTestQueryClient();
    await queryFixtures(errorClient).query.error(
      blockedUsersQueryOptions().queryKey,
      new Error("temporary failure"),
    );
    await renderWithProviders(<BlockedUsersSection />, {
      queryClient: errorClient,
      store: readyStore(),
      signedInAs: true,
    });
    expect(screen.getByRole("alert")).toHaveTextContent(m.settings_blocked_error());
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: m.common_try_again() }));
    expect(await screen.findByText(m.settings_blocked_empty())).toBeInTheDocument();
  });

  it("keeps the loaded list beside the error when a refresh fails", async () => {
    const queryClient = createTestQueryClient();
    const key = blockedUsersQueryOptions().queryKey;
    queryClient.setQueryData(key, { items: [makeBlockedUser({ id: "kept", name: "Kept" })] });
    await renderWithProviders(<BlockedUsersSection />, {
      queryClient,
      store: readyStore(),
      signedInAs: true,
    });
    await queryFixtures(queryClient).query.error(key, new Error("temporary failure"));

    expect(await screen.findByRole("alert")).toHaveTextContent(m.settings_blocked_error());
    expect(screen.getByText("Kept")).toBeInTheDocument();
  });

  it("renders linked and handle-less rows, unblocks the exact target, and locks every row", async () => {
    let release!: () => void;
    moderationApi.unblockUser.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ userId: "linked-1", blocked: false });
        }),
    );
    moderationApi.listBlocked.mockResolvedValue({ items: [] });
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(blockedUsersQueryOptions().queryKey, {
      items: [
        makeBlockedUser({
          id: "linked-1",
          name: "Linked Person",
          username: "linked",
          displayUsername: "Linked",
        }),
        makeBlockedUser({
          id: "handleless-1",
          name: "No Handle",
          username: null,
          displayUsername: null,
        }),
      ],
    });
    await renderWithProviders(<BlockedUsersSection />, { queryClient, signedInAs: true });
    const user = userEvent.setup();

    expect(screen.getByRole("link", { name: /Linked Person/ })).toHaveAttribute("href", "/@linked");
    expect(screen.getByText("No Handle").closest("a")).toBeNull();
    // Each button says who it unblocks, not one more "Unblock".
    const buttons = [
      screen.getByRole("button", { name: "Unblock Linked Person" }),
      screen.getByRole("button", { name: "Unblock No Handle" }),
    ];
    await user.click(buttons[0]);

    await waitFor(() => {
      expect(moderationApi.unblockUser).toHaveBeenCalledWith(
        expect.objectContaining({ path: "/api/v1/me/blocks/linked-1" }),
      );
      for (const button of buttons) expect(button).toBeDisabled();
    });
    release();
  });
});
