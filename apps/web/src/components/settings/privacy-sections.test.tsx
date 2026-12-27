import { beforeEach, describe, expect, it, vi } from "vitest";
import { setTestSession, setTestSocialProviders, signedInSession } from "@/test/auth-fixture";
import { createTestQueryClient, makeUserSummary } from "@/test/factories";
import { queryFixtures } from "@/test/query-fixtures";
import { renderWithProviders } from "@/test/render";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore } from "jotai";
import { authPendingAtom } from "@/atoms/auth";
import { sessionAtom } from "@/atoms/session";
import { linkedAccountsQueryKey } from "@/atoms/linked-accounts";
import { authClient } from "@/lib/auth-client";
import type { BlockedUser } from "@/lib/api-types";
import { blockedUsersQueryOptions, followRequestListQueryOptions } from "@/lib/query-definitions";
import { RestApiError } from "@/api/rest-client";
import { BlockedUsersSection } from "@/components/settings/blocked-users-section";
import { FollowRequestsSection } from "@/components/settings/follow-requests-section";
import { SignInAccounts } from "@/components/settings/linked-accounts-section";
import { m } from "@/paraglide/messages.js";
import { installModerationRest, moderationApi } from "@/test/moderation-rest";

/** The follow request routes: every answer a test does not expect fails loudly. */
const followRequestRest = vi.fn((url: string): Promise<object> => {
  throw new Error(`Unexpected REST call: ${url}`);
});
installModerationRest(followRequestRest);

const serverError = () =>
  new RestApiError(500, { code: "INTERNAL_SERVER_ERROR", message: "Something broke." });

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

// These lists stay idle until the session is ready (issue #353) — a store
// pre-seeded with the driven session, so each render mounts already-enabled
// and observes the seeded cache instead of a skeleton.
function readyStore() {
  const session = signedInSession();
  setTestSession(session);
  const store = createStore();
  // SAFETY: the complete session the fake store holds — the settings
  // atoms read only whether the viewer may fire, never the store identity.
  store.set(sessionAtom, session as never);
  return store;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("SignInAccounts", () => {
  it("keeps the notice out of the list, and the focus in the group after a retry", async () => {
    setTestSocialProviders([{ id: "google", label: "Google" }]);
    const queryClient = createTestQueryClient();
    await queryFixtures(queryClient).query.error(linkedAccountsQueryKey, new Error("offline"));
    let answer!: () => void;
    vi.mocked(authClient.listAccounts).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ data: [], error: null });
        }),
    );
    await renderWithProviders(<SignInAccounts />, { queryClient, signedInAs: true });
    const heading = screen.getByRole("heading", { name: m.settings_linked_sign_in_title() });
    const group = heading.parentElement;
    await userEvent.setup().click(screen.getByRole("button", { name: m.common_try_again() }));

    const status = await screen.findByText(m.settings_linked_loading());
    expect(status.closest("ul")).toBeNull();
    await waitFor(() => expect(group).toHaveFocus());
    act(() => answer());
    expect(await screen.findByRole("button", { name: "Link Google" })).toBeInTheDocument();
    expect(group).toHaveFocus();
  });

  it("links at once, and unlinks the exact account only after a second confirmation", async () => {
    setTestSocialProviders([
      { id: "google", label: "Google" },
      { id: "discord", label: "Discord" },
    ]);
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(linkedAccountsQueryKey, [
      { id: "row-credential", providerId: "credential", accountId: "credential-1" },
      { id: "row-google", providerId: "google", accountId: "google-1" },
    ]);
    await renderWithProviders(<SignInAccounts />, { queryClient, signedInAs: true });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Link Discord" }));
    expect(authClient.linkSocial).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "discord" }),
    );

    await user.click(screen.getByRole("button", { name: "Unlink Google" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(m.settings_linked_unlink_body({ provider: "Google" }));
    expect(authClient.unlinkAccount).not.toHaveBeenCalled();
    vi.mocked(authClient.listAccounts).mockResolvedValueOnce({
      data: [{ id: "row-credential", providerId: "credential", accountId: "credential-1" }],
      error: null,
    });
    await user.click(within(dialog).getByRole("button", { name: m.settings_linked_unlink() }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() =>
      expect(authClient.unlinkAccount).toHaveBeenCalledWith({ accountId: "row-google" }),
    );
    // Its Unlink button is gone with the link.
    await waitFor(() => expect(screen.getByRole("button", { name: "Link Google" })).toHaveFocus());

    // Linked again from another tab: a new account, which nobody asked to unlink.
    act(() => {
      queryClient.setQueryData(linkedAccountsQueryKey, [
        { id: "row-credential", providerId: "credential", accountId: "credential-1" },
        { id: "row-google-2", providerId: "google", accountId: "google-1" },
      ]);
    });
    expect(await screen.findByRole("button", { name: "Unlink Google" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("locks the last sign-in method and suppresses every provider action while busy", async () => {
    setTestSocialProviders([{ id: "google", label: "Google" }]);
    const lastClient = createTestQueryClient();
    lastClient.setQueryData(linkedAccountsQueryKey, [
      { id: "row-google", providerId: "google", accountId: "google-1" },
    ]);
    const last = await renderWithProviders(<SignInAccounts />, {
      queryClient: lastClient,
      signedInAs: true,
    });
    expect(screen.getByText(m.settings_linked_last_method())).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    last.unmount();

    setTestSocialProviders([
      { id: "google", label: "Google" },
      { id: "discord", label: "Discord" },
    ]);
    const store = createStore();
    store.set(authPendingAtom, true);
    const busyClient = createTestQueryClient();
    busyClient.setQueryData(linkedAccountsQueryKey, [
      { id: "row-credential", providerId: "credential", accountId: "credential-1" },
      { id: "row-google", providerId: "google", accountId: "google-1" },
    ]);
    await renderWithProviders(<SignInAccounts />, {
      store,
      queryClient: busyClient,
      signedInAs: true,
    });
    expect(screen.getByRole("button", { name: "Link Discord" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Unlink Google" })).toBeDisabled();
  });
});

describe("BlockedUsersSection", () => {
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
    for (const name of ["Linked Person", "No Handle"]) {
      expect(screen.getByText(name)).toHaveAttribute("dir", "auto");
    }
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

  // Wave 9C: a refused unblock left the row as it was, without a word.
  it("says on the person's row that unblocking failed", async () => {
    moderationApi.unblockUser.mockRejectedValueOnce(serverError());
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(blockedUsersQueryOptions().queryKey, {
      items: [
        makeBlockedUser({ id: "casey", name: "Casey" }),
        makeBlockedUser({ id: "morgan", name: "Morgan" }),
      ],
    });
    await renderWithProviders(<BlockedUsersSection />, {
      queryClient,
      store: readyStore(),
      signedInAs: true,
    });

    await userEvent.setup().click(screen.getByRole("button", { name: "Unblock Morgan" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(m.settings_blocked_unblock_error());
    expect(alert.closest("li")).toHaveTextContent("Morgan");
  });
});

describe("FollowRequestsSection", () => {
  // Wave 9C: a refused answer left the row as it was, without a word.
  it("says on the person's row that the last answer failed, for accept and reject alike", async () => {
    followRequestRest.mockRejectedValueOnce(serverError()).mockRejectedValueOnce(serverError());
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(followRequestListQueryOptions().queryKey, {
      pages: [
        {
          items: ["Casey", "Morgan"].map((name) => ({
            ...makeUserSummary({ id: name, name }),
            requestedAt: new Date("2026-02-01T00:00:00.000Z"),
          })),
          nextCursor: null,
        },
      ],
      pageParams: [undefined],
    });
    await renderWithProviders(<FollowRequestsSection />, {
      queryClient,
      store: readyStore(),
      signedInAs: true,
    });
    const user = userEvent.setup();
    expect(screen.getByText("Casey")).toHaveAttribute("dir", "auto");

    await user.click(screen.getByRole("button", { name: "Accept Casey" }));
    const accepting = await screen.findByRole("alert");
    expect(accepting).toHaveTextContent(m.settings_privacy_request_answer_error());
    expect(accepting.parentElement).toHaveTextContent("Casey");

    await user.click(screen.getByRole("button", { name: "Reject Morgan" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").parentElement).toHaveTextContent("Morgan"),
    );
  });
});
