import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { onlineManager, QueryObserver } from "@tanstack/react-query";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore } from "jotai";
import { toast } from "sonner";
import { GAMING_LINKS_PER_PROVIDER } from "@my-tuums/api/constants";
import { installTestRestFetch, RestApiError } from "@/api/rest-client";
import type { GamingAccount } from "@/atoms/gaming";
import { sessionAtom } from "@/atoms/session";
import { GamingAccounts } from "@/components/settings/gaming-accounts";
import { RIOT_DISCLAIMER } from "@/components/riot-disclaimer";
import {
  gamingAccountsQueryOptions,
  postListQueryKeyPrefix,
  searchPostsQueryKeyPrefix,
  threadQueryKeyPrefix,
} from "@/lib/query-definitions";
import { m } from "@/paraglide/messages.js";
import { setTestSession, signedInSession } from "@/test/auth-fixture";
import { createTestQueryClient } from "@/test/factories";
import { queryFixtures } from "@/test/query-fixtures";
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
  syncAchievements: false,
  syncDota2: false,
  showOnGamePages: false,
  createdAt: "2026-12-24T00:00:00.000Z",
  ...overrides,
});

const rest = vi.fn<(url: string, options: RequestInit) => Promise<object>>();
const requests = () =>
  rest.mock.calls.map(([url, { method, body }]) => ({ url, method, body: body ?? null }));

/** Whether the viewer's own profile offers Dota 2 on the account, and whether it was asked. */
let offersDota2: boolean;
let profileAsked: boolean;

beforeEach(() => {
  rest.mockReset();
  offersDota2 = false;
  profileAsked = false;
  installTestRestFetch((url: string, options: RequestInit) => {
    if (!url.endsWith("/users/alexmercer/gaming")) return rest(url, options);
    profileAsked = true;
    return Promise.resolve({ status: "ok", accounts: [{ linkId: "link-1", offersDota2 }] });
  });
});
afterEach(() => vi.unstubAllGlobals());

function renderSection(items?: GamingAccount[], queryClient = createTestQueryClient()) {
  if (items) {
    queryClient.setQueryData(gamingAccountsQueryOptions().queryKey, { items, nextCursor: null });
  }
  // Signed in from the first render, so the seeded list is not fetched again.
  const session = signedInSession();
  setTestSession(session);
  const store = createStore();
  // SAFETY: the complete session the fake store holds; the atoms read only whether the viewer may fire.
  store.set(sessionAtom, session as never);
  return renderWithProviders(<GamingAccounts />, { queryClient, store, signedInAs: true });
}

/** A row's button, named after its action and its row: "Link Steam", "Manage Gordon". */
const rowButton = (action: string, name: string) =>
  screen.getByRole("button", { name: `${action} ${name}` });

describe("GamingAccounts", () => {
  it("leaves for Steam only after the person ticks the consent box", async () => {
    const assign = vi.fn<(url: string) => void>();
    vi.stubGlobal("location", { assign, origin: "https://mytuums.test" });
    rest.mockResolvedValue({ authorizeUrl: "https://steamcommunity.com/openid/login?x=1" });
    await renderSection([]);
    const user = userEvent.setup();
    const open = rowButton(m.settings_linked_link(), "Steam");
    await user.click(open);

    // A tick from an earlier opening is not consent to this link.
    await user.click(await screen.findByRole("checkbox"));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.click(open);

    await screen.findByRole("dialog");
    const link = screen.getByRole("button", {
      name: m.settings_gaming_link({ provider: "Steam" }),
    });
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

  it("stays open while it leaves for Steam, and can be closed once that failed", async () => {
    let refuse!: (error: Error) => void;
    rest.mockReturnValue(
      new Promise((_resolve, reject) => {
        refuse = reject;
      }),
    );
    await renderSection([]);
    const user = userEvent.setup();
    await user.click(rowButton(m.settings_linked_link(), "Steam"));
    await user.click(await screen.findByRole("checkbox"));
    await user.click(
      screen.getByRole("button", { name: m.settings_gaming_link({ provider: "Steam" }) }),
    );

    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: m.common_close() }));
    expect(screen.getByRole("dialog")).not.toHaveAttribute("data-closed");

    refuse(new Error("offline"));
    await screen.findByRole("alert");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("fails at once offline, so the dialog can be closed", async () => {
    onlineManager.setOnline(false);
    onTestFinished(() => onlineManager.setOnline(true));
    rest.mockRejectedValue(new TypeError("Failed to fetch"));
    await renderSection([]);
    const user = userEvent.setup();
    await user.click(rowButton(m.settings_linked_link(), "Steam"));
    await user.click(await screen.findByRole("checkbox"));
    await user.click(
      screen.getByRole("button", { name: m.settings_gaming_link({ provider: "Steam" }) }),
    );

    await screen.findByRole("alert");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps the notice out of the list, and the focus in the group after a retry", async () => {
    const queryClient = createTestQueryClient();
    const { queryKey } = gamingAccountsQueryOptions();
    await queryFixtures(queryClient).query.error(queryKey, new Error("offline"));
    let answer!: (list: { items: GamingAccount[]; nextCursor: null }) => void;
    rest.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    await renderSection(undefined, queryClient);
    const group = screen.getByRole("heading", { name: m.settings_gaming_title() }).parentElement;
    await userEvent.setup().click(screen.getByRole("button", { name: m.common_try_again() }));

    const status = await screen.findByText(m.settings_gaming_loading());
    expect(status.closest("ul")).toBeNull();
    await waitFor(() => expect(group).toHaveFocus());
    answer({ items: [account()], nextCursor: null });
    expect(await screen.findByText("Gordon")).toBeInTheDocument();
    expect(group).toHaveFocus();
  });

  it("offers no further link once the limit is reached", async () => {
    await renderSection(
      Array.from({ length: GAMING_LINKS_PER_PROVIDER }, (_, index) =>
        account({ linkId: `link-${index}` }),
      ),
    );
    expect(
      screen.getByText(m.settings_gaming_limit({ count: GAMING_LINKS_PER_PROVIDER })),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: / Steam$/ })).toBeNull();
    expect(rowButton(m.settings_linked_link(), "Riot Games")).toBeEnabled();
  });

  it("saves both settings in one request, with nothing the person left alone", async () => {
    rest.mockResolvedValue(account({ visibility: "followers", showLibrary: true }));
    await renderSection([account()]);
    const user = userEvent.setup();
    expect(screen.queryByRole("switch")).toBeNull();
    await user.click(rowButton(m.settings_linked_manage(), "Gordon"));
    const save = screen.getByRole("button", { name: m.common_save() });
    expect(save).toBeDisabled();

    await user.click(screen.getByRole("combobox", { name: m.settings_gaming_visibility_label() }));
    await user.click(
      await screen.findByRole("option", { name: m.settings_gaming_visibility_followers() }),
    );
    await user.click(screen.getByRole("switch", { name: m.settings_gaming_library_label() }));
    expect(rest).not.toHaveBeenCalled();
    // Closing the panel must not lose what is not saved yet.
    await user.click(rowButton(m.settings_linked_manage(), "Gordon"));
    await user.click(rowButton(m.settings_linked_manage(), "Gordon"));
    await user.click(save);

    await waitFor(() => expect(save).toBeDisabled());
    expect(requests()).toEqual([
      {
        url: "/api/v1/me/gaming-accounts/link-1",
        method: "PATCH",
        body: JSON.stringify({ visibility: "followers", showLibrary: true }),
      },
    ]);
    await user.click(rowButton(m.settings_linked_manage(), "Gordon"));
    expect(screen.getByText(m.settings_gaming_visible_followers())).toBeInTheDocument();
  });

  it("says on the closed row that a change is not saved, or could not be", async () => {
    let refuse!: (error: Error) => void;
    rest.mockReturnValue(
      new Promise((_resolve, reject) => {
        refuse = reject;
      }),
    );
    await renderSection([account({ visibility: "everyone", showLibrary: true })]);
    const user = userEvent.setup();
    const manage = rowButton(m.settings_linked_manage(), "Gordon");
    await user.click(manage);
    await user.click(screen.getByRole("switch", { name: m.settings_gaming_library_label() }));
    await user.click(screen.getByRole("button", { name: m.common_save() }));
    await user.click(manage);

    expect(screen.getByText(m.settings_gaming_unsaved())).toBeInTheDocument();
    expect(screen.queryByText(m.settings_gaming_visible_everyone())).toBeNull();
    refuse(new Error("offline"));
    // By role, so the one inside the hidden panel does not count.
    expect(await screen.findByRole("alert")).toHaveTextContent(m.settings_gaming_save_error());

    await user.click(manage);
    await user.click(screen.getByRole("switch", { name: m.settings_gaming_library_label() }));
    await user.click(manage);
    expect(screen.getByText(m.settings_gaming_visible_everyone())).toBeInTheDocument();
  });

  it("says beside the achievements switch what saving agrees to, or deletes", async () => {
    rest.mockResolvedValue(account({ syncAchievements: true }));
    await renderSection([account()]);
    const user = userEvent.setup();
    const manage = rowButton(m.settings_linked_manage(), "Gordon");
    await user.click(manage);
    const achievements = screen.getByRole("switch", {
      name: m.settings_gaming_achievements_label(),
    });
    expect(achievements).not.toBeChecked();
    expect(achievements).not.toHaveAccessibleDescription();

    await user.click(achievements);
    expect(achievements).toHaveAccessibleDescription(
      `${m.settings_gaming_achievements_consent()} ${m.legal_privacy_policy()}`,
    );
    expect(screen.getByRole("link", { name: m.legal_privacy_policy() })).toHaveAttribute(
      "href",
      "/privacy",
    );
    // Not agreed to yet, and the closed row says so.
    expect(rest).not.toHaveBeenCalled();
    await user.click(manage);
    expect(screen.getByText(m.settings_gaming_unsaved())).toBeInTheDocument();
    await user.click(manage);

    await user.click(screen.getByRole("button", { name: m.common_save() }));
    await waitFor(() => expect(achievements).not.toHaveAccessibleDescription());
    expect(achievements).toBeChecked();
    expect(requests()).toEqual([
      {
        url: "/api/v1/me/gaming-accounts/link-1",
        method: "PATCH",
        body: JSON.stringify({ syncAchievements: true }),
      },
    ]);

    await user.click(achievements);
    expect(achievements).toHaveAccessibleDescription(m.settings_gaming_achievements_erasure());
  });

  it("offers game pages only with the library shown, asks for the consent, and can always turn it off", async () => {
    await renderSection([account()]);
    const user = userEvent.setup();
    await user.click(rowButton(m.settings_linked_manage(), "Gordon"));
    const library = screen.getByRole("switch", { name: m.settings_gaming_library_label() });
    const gamePages = screen.getByRole("switch", { name: m.settings_gaming_game_pages_label() });
    const save = screen.getByRole("button", { name: m.common_save() });
    expect(gamePages).toHaveAttribute("aria-disabled", "true");

    await user.click(library);
    expect(gamePages).not.toHaveAttribute("aria-disabled", "true");
    expect(gamePages).not.toHaveAccessibleDescription();
    await user.click(gamePages);
    // The account is still visible only to its owner, so the consent comes with the warning.
    expect(gamePages).toHaveAccessibleDescription(
      `${m.settings_gaming_game_pages_consent()} ${m.legal_privacy_policy()} ${m.settings_gaming_game_pages_nobody()}`,
    );
    rest.mockResolvedValue(account({ showLibrary: true, showOnGamePages: true }));
    await user.click(save);
    await waitFor(() =>
      expect(gamePages).toHaveAccessibleDescription(m.settings_gaming_game_pages_nobody()),
    );
    expect(gamePages).toBeChecked();

    await user.click(library);
    expect(gamePages).not.toHaveAttribute("aria-disabled", "true");
    await user.click(gamePages);
    expect(gamePages).not.toBeChecked();
    expect(gamePages).not.toHaveAccessibleDescription();
    rest.mockResolvedValue(account());
    await user.click(save);
    await waitFor(() => expect(save).toBeDisabled());
    expect(requests().map(({ body }) => body)).toEqual([
      JSON.stringify({ showLibrary: true, showOnGamePages: true }),
      JSON.stringify({ showLibrary: false, showOnGamePages: false }),
    ]);
  });

  it("warns that nobody sees them on game pages once the library is hidden", async () => {
    await renderSection([
      account({ visibility: "followers", showLibrary: true, showOnGamePages: true }),
    ]);
    const user = userEvent.setup();
    await user.click(rowButton(m.settings_linked_manage(), "Gordon"));
    const library = screen.getByRole("switch", { name: m.settings_gaming_library_label() });
    const gamePages = screen.getByRole("switch", { name: m.settings_gaming_game_pages_label() });
    expect(gamePages).not.toHaveAccessibleDescription();
    await user.click(library);
    expect(gamePages).toHaveAccessibleDescription(m.settings_gaming_game_pages_nobody());
    await user.click(gamePages);
    expect(gamePages).not.toHaveAccessibleDescription();
  });

  it("asks for the game pages consent alone when followers can see the library", async () => {
    await renderSection([account({ visibility: "followers", showLibrary: true })]);
    const user = userEvent.setup();
    await user.click(rowButton(m.settings_linked_manage(), "Gordon"));
    const gamePages = screen.getByRole("switch", { name: m.settings_gaming_game_pages_label() });
    await user.click(gamePages);
    expect(gamePages).toHaveAccessibleDescription(
      `${m.settings_gaming_game_pages_consent()} ${m.legal_privacy_policy()}`,
    );
  });

  it("says that the counts take a while only when saving turns achievements on", async () => {
    const success = vi.spyOn(toast, "success").mockReturnValue("t");
    onTestFinished(() => success.mockRestore());
    await renderSection([account()]);
    const user = userEvent.setup();
    await user.click(rowButton(m.settings_linked_manage(), "Gordon"));
    const save = screen.getByRole("button", { name: m.common_save() });
    const saveSwitch = async (label: string, saved: Partial<GamingAccount>) => {
      rest.mockResolvedValue(account(saved));
      await user.click(screen.getByRole("switch", { name: label }));
      await user.click(save);
      await waitFor(() => expect(save).toBeDisabled());
    };

    const on = { syncAchievements: true };
    await saveSwitch(m.settings_gaming_achievements_label(), on);
    // They were on already, so nothing new is on its way.
    await saveSwitch(m.settings_gaming_library_label(), { ...on, showLibrary: true });
    await saveSwitch(m.settings_gaming_achievements_label(), { showLibrary: true });
    expect(success.mock.calls.map(([message]) => message)).toEqual([
      m.settings_gaming_saved_achievements(),
      m.settings_gaming_saved(),
      m.settings_gaming_saved(),
    ]);
  });

  it("drops the posts on screen when achievements or Dota 2 go off and at an unlink, even if they cannot load again", async () => {
    const queryClient = createTestQueryClient();
    const keys = [
      [...postListQueryKeyPrefix, { limit: 20 }],
      [...threadQueryKeyPrefix, "post-1"],
      [...searchPostsQueryKeyPrefix, { q: "half-life" }],
    ];
    const shown = () => keys.map((queryKey) => queryClient.getQueryData(queryKey));
    const show = () => {
      for (const queryKey of keys) queryClient.setQueryData(queryKey, "12 of 50");
    };
    show();
    for (const queryKey of keys) {
      const observer = new QueryObserver(queryClient, {
        queryKey,
        queryFn: () => Promise.reject(new Error("offline")),
        staleTime: Infinity,
        retry: false,
      });
      onTestFinished(observer.subscribe(() => undefined));
    }
    offersDota2 = true;
    await renderSection([account()], queryClient);
    const user = userEvent.setup();
    await user.click(rowButton(m.settings_linked_manage(), "Gordon"));
    const save = screen.getByRole("button", { name: m.common_save() });
    const saveSetting = async (label: string, settings: Partial<GamingAccount>) => {
      const saved = account(settings);
      rest.mockImplementation(() => {
        // A refetch that ends first already holds the new setting.
        queryClient.setQueryData(gamingAccountsQueryOptions().queryKey, {
          items: [saved],
          nextCursor: null,
        });
        return Promise.resolve(saved);
      });
      await user.click(await screen.findByRole("switch", { name: label }));
      await user.click(save);
      await waitFor(() => expect(save).toBeDisabled());
    };

    for (const [label, on, off] of [
      [
        m.settings_gaming_achievements_label(),
        { syncAchievements: true },
        { syncAchievements: false },
      ],
      [m.settings_gaming_dota2_label(), { syncDota2: true }, { syncDota2: false }],
    ] satisfies [string, Partial<GamingAccount>, Partial<GamingAccount>][]) {
      await saveSetting(label, on);
      expect(shown()).toEqual(["12 of 50", "12 of 50", "12 of 50"]);
      await saveSetting(label, off);
      await waitFor(() => expect(shown()).toEqual([undefined, undefined, undefined]));
      show();
    }

    rest.mockResolvedValue({ removed: true });
    await user.click(rowButton(m.settings_linked_unlink(), "Gordon"));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: m.settings_linked_unlink() }));
    await waitFor(() => expect(shown()).toEqual([undefined, undefined, undefined]));
  });

  describe("Dota 2 on a Steam account", () => {
    const dota2 = () => screen.findByRole("switch", { name: m.settings_gaming_dota2_label() });
    const showMatches = () =>
      screen.getByRole("switch", { name: m.settings_gaming_matches_label() });
    const save = (user: ReturnType<typeof userEvent.setup>) =>
      user.click(screen.getByRole("button", { name: m.common_save() }));
    const saved = () => requests().map(({ body }) => body);
    async function manage(...accounts: GamingAccount[]) {
      const rendered = await renderSection(accounts);
      const user = userEvent.setup();
      await user.click(rowButton(m.settings_linked_manage(), "Gordon"));
      return { user, ...rendered };
    }

    it("asks for the consent, and unlocks the matches only with it", async () => {
      offersDota2 = true;
      rest.mockResolvedValue(account({ syncDota2: true, showMatches: true }));
      const { user } = await manage(account());
      const toggle = await dota2();
      expect(toggle).not.toBeChecked();
      expect(toggle).not.toHaveAccessibleDescription();
      expect(showMatches()).toHaveAttribute("aria-disabled", "true");

      await user.click(toggle);
      expect(toggle).toHaveAccessibleDescription(
        `${m.settings_gaming_dota2_consent()} ${m.legal_privacy_policy()}`,
      );
      expect(showMatches()).not.toHaveAttribute("aria-disabled", "true");
      expect(showMatches()).not.toBeChecked();
      await user.click(showMatches());
      await save(user);
      await waitFor(() => expect(toggle).not.toHaveAccessibleDescription());
      expect(saved()).toEqual([JSON.stringify({ syncDota2: true, showMatches: true })]);
    });

    it("says what turning it off deletes, hides the matches with it, and sends only that", async () => {
      const on = account({ syncDota2: true, showMatches: true });
      rest.mockResolvedValue(account());
      const { user } = await manage(on);
      const toggle = await dota2();
      // A choice about the matches does not outlive the setting they depend on.
      await user.click(showMatches());
      await user.click(toggle);
      expect(toggle).toHaveAccessibleDescription(m.settings_gaming_dota2_erasure());
      expect(showMatches()).not.toBeChecked();
      expect(showMatches()).toHaveAttribute("aria-disabled", "true");
      await save(user);
      await waitFor(() => expect(saved()).toEqual([JSON.stringify({ syncDota2: false })]));
    });

    it("is not offered while Gaming has it closed, and can still be turned off then", async () => {
      const { user, unmount } = await manage(account());
      await waitFor(() => expect(profileAsked).toBe(true));
      expect(screen.queryByRole("switch", { name: m.settings_gaming_dota2_label() })).toBeNull();
      expect(screen.queryByRole("switch", { name: m.settings_gaming_matches_label() })).toBeNull();
      unmount();

      await manage(account({ syncDota2: true }));
      await user.click(await dota2());
      expect(await dota2()).not.toBeChecked();
    });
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
    const user = userEvent.setup();
    await user.click(rowButton(m.settings_linked_manage(), "Gordon"));
    await user.click(rowButton(m.settings_linked_manage(), "Alyx"));
    await user.click(rowButton(m.settings_gaming_refresh(), "Gordon"));

    expect(await screen.findByRole("button", { name: /1:(30|29) Gordon$/ })).toBeDisabled();
    // One alert for two accounts: the other one shows nothing.
    expect(screen.getByRole("alert")).toHaveTextContent(m.gaming_error_refresh_cooldown());
    expect(rowButton(m.settings_gaming_refresh(), "Alyx")).toBeEnabled();
  });

  it("unlinks only after a second confirmation", async () => {
    rest.mockResolvedValue({ removed: true });
    await renderSection([account()]);
    const user = userEvent.setup();

    await user.click(rowButton(m.settings_linked_manage(), "Gordon"));
    await user.click(rowButton(m.settings_linked_unlink(), "Gordon"));
    expect(rest).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: m.settings_linked_unlink() }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByText("Gordon")).toBeNull();
    // Its own button left with the row, so the focus goes to the provider's.
    await waitFor(() => expect(rowButton(m.settings_linked_link(), "Steam")).toHaveFocus());
    expect(requests()).toEqual([
      { url: "/api/v1/me/gaming-accounts/link-1", method: "DELETE", body: null },
    ]);
  });

  describe("Riot Games", () => {
    const riot = (overrides: Partial<GamingAccount> = {}) =>
      account({ provider: "riot", displayName: "Faker#KR1", ...overrides });
    const linkButton = () =>
      screen.getByRole("button", { name: m.settings_gaming_link({ provider: "Riot Games" }) });

    it("asks for its own consent, and says when Riot accounts cannot be linked yet", async () => {
      rest.mockRejectedValue(
        new RestApiError(400, {
          code: "BAD_REQUEST",
          message: "This provider cannot be linked yet.",
          details: { reason: "PROVIDER_DISABLED" },
        }),
      );
      await renderSection([]);
      expect(screen.getByText(RIOT_DISCLAIMER)).toBeInTheDocument();
      const user = userEvent.setup();
      await user.click(rowButton(m.settings_linked_link(), "Riot Games"));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText(RIOT_DISCLAIMER)).toBeInTheDocument();
      const consent = screen.getByRole("checkbox", { name: m.settings_gaming_consent_riot() });
      expect(consent).not.toBeChecked();
      expect(linkButton()).toBeDisabled();

      await user.click(consent);
      await user.click(linkButton());
      expect(
        await screen.findByText(m.gaming_error_provider_disabled({ provider: "Riot Games" })),
      ).toBeInTheDocument();
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(requests()).toEqual([
        {
          url: "/api/v1/me/gaming-accounts/link-attempts",
          method: "POST",
          body: JSON.stringify({ provider: "riot", consent: true }),
        },
      ]);
    });

    it("shares matches and the public page only when asked, then links to that page", async () => {
      // The path of the stats page is in the profile's answer, which this test gives.
      installTestRestFetch(rest);
      const synced = { status: "ok", lastSyncedAt: null, nextRefreshAt: null } as const;
      const saved = riot({ showMatches: true, publicStatsProfile: true });
      rest.mockImplementation((_url, { method }) =>
        Promise.resolve(
          method === "PATCH"
            ? saved
            : {
                status: "ok",
                accounts: [
                  {
                    linkId: "link-1",
                    provider: "riot",
                    displayName: "Faker#KR1",
                    showsLibrary: false,
                    showsMatches: true,
                    showsLevel: false,
                    steam: null,
                    faceit: null,
                    publicPath: null,
                    sync: null,
                    games: [
                      {
                        game: "lol",
                        region: "euw",
                        publicPath: "/lol/euw/Faker-KR1",
                        sync: synced,
                      },
                      { game: "tft", region: "euw", publicPath: null, sync: synced },
                    ],
                  },
                ],
              },
        ),
      );
      await renderSection([riot()]);
      const user = userEvent.setup();
      await user.click(rowButton(m.settings_linked_manage(), "Faker#KR1"));
      expect(screen.queryByRole("switch", { name: m.settings_gaming_library_label() })).toBeNull();
      expect(
        screen.queryByRole("switch", { name: m.settings_gaming_achievements_label() }),
      ).toBeNull();

      const matches = screen.getByRole("switch", { name: m.settings_gaming_matches_label() });
      const stats = screen.getByRole("switch", { name: m.settings_gaming_stats_label() });
      expect(matches).not.toBeChecked();
      expect(stats).not.toBeChecked();
      await user.click(matches);
      await user.click(stats);
      await user.click(screen.getByRole("button", { name: m.common_save() }));
      const page = await screen.findByRole("link", {
        name: m.riot_stats_link({ game: "LoL EUW", site: "preview-stats.mytuums.com" }),
      });
      expect(page).toHaveAttribute("href", "https://preview-stats.mytuums.com/lol/euw/Faker-KR1");
      expect(requests().filter(({ method }) => method === "PATCH")).toEqual([
        {
          url: "/api/v1/me/gaming-accounts/link-1",
          method: "PATCH",
          body: JSON.stringify({ showMatches: true, publicStatsProfile: true }),
        },
      ]);
    });

    it("warns that unlinking removes the matches from posts", async () => {
      rest.mockResolvedValue({ status: "ok", accounts: [] });
      await renderSection([riot()]);
      const user = userEvent.setup();
      await user.click(rowButton(m.settings_linked_manage(), "Faker#KR1"));
      await user.click(rowButton(m.settings_linked_unlink(), "Faker#KR1"));
      expect(await screen.findByRole("dialog")).toHaveTextContent(
        m.settings_gaming_unlink_body_riot(),
      );
    });
  });

  describe("FACEIT", () => {
    const faceit = (overrides: Partial<GamingAccount> = {}) =>
      account({ provider: "faceit", displayName: "gordon_cs", showRanks: true, ...overrides });

    it("asks for its own consent, and says that linking is coming soon", async () => {
      rest.mockRejectedValue(
        new RestApiError(400, {
          code: "BAD_REQUEST",
          message: "This provider cannot be linked yet.",
          details: { reason: "PROVIDER_DISABLED" },
        }),
      );
      await renderSection([]);
      const user = userEvent.setup();
      await user.click(rowButton(m.settings_linked_link(), "FACEIT"));
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveTextContent(m.settings_gaming_link_body_faceit());
      const consent = screen.getByRole("checkbox", { name: m.settings_gaming_consent_faceit() });
      const link = screen.getByRole("button", {
        name: m.settings_gaming_link({ provider: "FACEIT" }),
      });
      expect(consent).not.toBeChecked();
      expect(link).toBeDisabled();

      await user.click(consent);
      await user.click(link);
      expect(await screen.findByRole("alert")).toHaveTextContent(/^Coming soon/);
      expect(requests()).toEqual([
        {
          url: "/api/v1/me/gaming-accounts/link-attempts",
          method: "POST",
          body: JSON.stringify({ provider: "faceit", consent: true }),
        },
      ]);
    });

    it("saves the level, the matches and the stats page, then links to that page", async () => {
      // The path of the stats page is in the profile's answer, which this test gives.
      installTestRestFetch(rest);
      rest.mockImplementation((_url, { method }) =>
        Promise.resolve(
          method === "PATCH"
            ? faceit({ showRanks: false, showMatches: true, publicStatsProfile: true })
            : {
                status: "ok",
                accounts: [
                  {
                    linkId: "link-1",
                    provider: "faceit",
                    displayName: "gordon_cs",
                    showsLibrary: false,
                    showsMatches: true,
                    showsLevel: false,
                    steam: null,
                    faceit: null,
                    sync: null,
                    games: [],
                    publicPath: "/cs2/gordon_cs",
                  },
                ],
              },
        ),
      );
      await renderSection([faceit()]);
      const user = userEvent.setup();
      await user.click(rowButton(m.settings_linked_manage(), "gordon_cs"));
      expect(screen.queryByRole("switch", { name: m.settings_gaming_library_label() })).toBeNull();
      const level = screen.getByRole("switch", { name: m.settings_gaming_level_label() });
      expect(level).toBeChecked();
      await user.click(level);
      await user.click(screen.getByRole("switch", { name: m.settings_gaming_matches_label() }));
      await user.click(screen.getByRole("switch", { name: m.settings_gaming_stats_label() }));
      await user.click(screen.getByRole("button", { name: m.common_save() }));
      expect(
        await screen.findByRole("link", {
          name: m.riot_stats_link({ game: "CS2", site: "preview-stats.mytuums.com" }),
        }),
      ).toHaveAttribute("href", "https://preview-stats.mytuums.com/cs2/gordon_cs");
      expect(requests().filter(({ method }) => method === "PATCH")).toEqual([
        {
          url: "/api/v1/me/gaming-accounts/link-1",
          method: "PATCH",
          body: JSON.stringify({ showRanks: false, showMatches: true, publicStatsProfile: true }),
        },
      ]);
    });

    it("warns that unlinking removes the matches from posts", async () => {
      rest.mockResolvedValue({ status: "ok", accounts: [] });
      await renderSection([faceit()]);
      const user = userEvent.setup();
      await user.click(rowButton(m.settings_linked_manage(), "gordon_cs"));
      await user.click(rowButton(m.settings_linked_unlink(), "gordon_cs"));
      expect(await screen.findByRole("dialog")).toHaveTextContent(
        m.settings_gaming_unlink_body_faceit(),
      );
    });
  });
});
