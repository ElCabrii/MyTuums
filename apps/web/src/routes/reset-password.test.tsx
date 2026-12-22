import { expect, it } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore } from "jotai";
import { resetPasswordDoneAtom } from "@/atoms/auth";
import { Route } from "@/routes/reset-password";
import { setTestSignedOut } from "@/test/auth-fixture";
import { renderWithProviders } from "@/test/render";
import { m } from "@/paraglide/messages.js";

const DRAFT_KEY = "my-tuums.composer-draft";

it("Log in after a reset keeps the person's own saved post", async () => {
  const saved = JSON.stringify({ ownerId: "test-viewer", text: "Half a thought" });
  localStorage.setItem(DRAFT_KEY, saved);
  const ResetPasswordPage = Route.options.component;
  if (!ResetPasswordPage) throw new Error("The route has no component");
  const store = createStore();
  store.set(resetPasswordDoneAtom, true);
  const { router } = await renderWithProviders(<ResetPasswordPage />, {
    store,
    initialPath: "/reset-password?token=t",
    signedInAs: true,
  });

  await userEvent.setup().click(screen.getByRole("button", { name: m.auth_log_in() }));
  act(() => setTestSignedOut());
  await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
  // An erase would load the composer module on demand first.
  await import("@/atoms/composer");
  await act(() => new Promise((resolve) => setTimeout(resolve)));

  expect(localStorage.getItem(DRAFT_KEY)).toBe(saved);
  localStorage.clear();
});
