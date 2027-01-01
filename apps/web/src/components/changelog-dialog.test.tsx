import { describe, expect, it } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore } from "jotai";
import { seenChangelogVersionAtom } from "@/atoms/changelog";
import { sessionAtom } from "@/atoms/session";
import type { BuiltChangelog } from "@/build/changelog";
import { ChangelogDialog } from "@/components/changelog-dialog";
import { Footer } from "@/components/footer";
import { sessionStore } from "@/lib/auth-client";
import { setTestSession, signedInSession } from "@/test/auth-fixture";
import { renderWithProviders, type RenderWithProvidersOptions } from "@/test/render";
import { m } from "@/paraglide/messages.js";

const STORAGE_KEY = "my-tuums.seen-changelog-version";

/** A quiet patch, running after the release that was announced. */
const CHANGELOG: BuiltChangelog = {
  current: {
    version: "0.20.1",
    notes: { en: "<p>Small fixes</p>", fr: "<p>Petites corrections</p>" },
  },
  latestAnnounced: {
    version: "0.20.0",
    notes: { en: "<h2>Highlights</h2>", fr: "<h2>Nouveautés</h2>" },
  },
};

/** The session is in the store before the first render, as after the app's splash. */
function renderApp(
  seen: string | null,
  { signedInAs = false, ...options }: RenderWithProvidersOptions = {},
  changelog = CHANGELOG,
) {
  const store = createStore();
  if (signedInAs !== false) {
    setTestSession(signedInSession(signedInAs === true ? {} : signedInAs));
    store.set(sessionAtom, sessionStore.get());
  }
  if (seen) store.set(seenChangelogVersionAtom, seen);
  return renderWithProviders(
    <>
      <Footer changelog={changelog} />
      <ChangelogDialog changelog={changelog} />
    </>,
    { ...options, signedInAs, store },
  );
}

const versionButton = () =>
  screen.getByRole("button", { name: m.changelog_dialog_title({ version: "0.20.1" }) });

describe("the announcement", () => {
  it("shows a returning person the announced release once, past a quiet patch", async () => {
    const user = userEvent.setup();
    const { router } = await renderApp("0.19.0", { signedInAs: true });

    expect(
      await screen.findByRole("dialog", { name: m.changelog_dialog_title({ version: "0.20.0" }) }),
    ).toHaveTextContent("Highlights");
    await user.click(screen.getByRole("button", { name: m.changelog_dialog_dismiss() }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(localStorage.getItem(STORAGE_KEY)).toBe('"0.20.0"');

    await act(() => router.navigate({ to: "/privacy" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("records a signed-in device's first version without a word", async () => {
    await renderApp(null, { signedInAs: true });

    await waitFor(() => expect(localStorage.getItem(STORAGE_KEY)).toBe('"0.20.1"'));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.each([null, "0.19.0"])("leaves a signed-out visitor alone (seen: %s)", async (seen) => {
    await renderApp(seen, { initialPath: "/login" });

    expect(versionButton()).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(localStorage.getItem(STORAGE_KEY)).toBe(seen && JSON.stringify(seen));
  });

  it("yields to mandatory legal consent", async () => {
    await renderApp("0.19.0", { signedInAs: { legalVersion: "2020-01-01" } });

    expect(versionButton()).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(localStorage.getItem(STORAGE_KEY)).toBe('"0.19.0"');
  });
});

describe("the footer version", () => {
  it.each([
    ["signed out", false, null],
    ["signed in", true, "0.21.0"],
  ])(
    "opens the running release's notes %s and keeps what is stored",
    async (_case, signedInAs, seen) => {
      const user = userEvent.setup();
      await renderApp(seen, { signedInAs });

      await user.click(versionButton());
      expect(
        await screen.findByRole("dialog", {
          name: m.changelog_dialog_title({ version: "0.20.1" }),
        }),
      ).toHaveTextContent("Small fixes");
      await user.click(screen.getByRole("button", { name: m.changelog_dialog_dismiss() }));

      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(versionButton()).toHaveFocus();
      expect(localStorage.getItem(STORAGE_KEY)).toBe(seen && JSON.stringify(seen));
    },
  );

  it("counts as seen once a signed-in person closes the notes", async () => {
    const user = userEvent.setup();
    // Outdated consent holds the announcement back, so the footer comes first.
    await renderApp("0.19.0", { signedInAs: { legalVersion: "2020-01-01" } });

    await user.click(versionButton());
    await user.click(await screen.findByRole("button", { name: m.changelog_dialog_dismiss() }));

    expect(localStorage.getItem(STORAGE_KEY)).toBe('"0.20.1"');
  });

  it("closes its notes when the page changes", async () => {
    const user = userEvent.setup();
    const { router } = await renderApp(null, { initialPath: "/login" });
    await user.click(versionButton());
    await screen.findByRole("dialog");

    await act(() => router.navigate({ to: "/privacy" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("is plain text for a release without notes", async () => {
    await renderApp(
      null,
      {},
      {
        current: { version: "0.20.1", notes: null },
        latestAnnounced: null,
      },
    );

    expect(screen.getByText("v0.20.1")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /0\.20\.1/ })).not.toBeInTheDocument();
  });
});
