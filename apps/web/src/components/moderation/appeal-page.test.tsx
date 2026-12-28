import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { focusManager, onlineManager, QueryClient } from "@tanstack/react-query";
import { RestApiError, RestUnreachableError } from "@/api/rest-client";

import { renderWithProviders } from "@/test/render";
import { appealReasonAtom } from "@/atoms/moderation";
import { AppealPage } from "@/components/moderation/appeal-page";
import { m } from "@/paraglide/messages.js";
import { installModerationRest, moderationApi } from "@/test/moderation-rest";

installModerationRest();

beforeEach(() => {
  vi.clearAllMocks();
  // The default for every card-state test below: the preview resolves to
  // nothing, which is what a suspension or ban link returns and what a
  // signed-out visitor never asks for. The preview must not participate in
  // any of those states, so they assert against a page that has none.
  moderationApi.previewAppeal.mockResolvedValue({ post: null });
  // Likewise the check: every test but its own is about a link that can be appealed.
  moderationApi.checkAppeal.mockResolvedValue({ appealable: true });
});

describe("AppealPage — the check before the form", () => {
  const reasonField = () => screen.queryByLabelText(m.appeal_field_reason());

  it("shows the form only once the server says the appeal can be opened", async () => {
    let allow = () => {};
    moderationApi.checkAppeal.mockReturnValue(
      new Promise((resolve) => (allow = () => resolve({ appealable: true }))),
    );
    await renderWithProviders(<AppealPage />, { initialPath: "/appeal?token=some-token" });

    expect(await screen.findByRole("status")).toHaveTextContent(m.appeal_checking());
    expect(reasonField()).not.toBeInTheDocument();
    expect(moderationApi.checkAppeal).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/api/v1/appeals/checks", body: { token: "some-token" } }),
    );

    allow();
    expect(await screen.findByLabelText(m.appeal_field_reason())).toBeInTheDocument();
  });

  it("says a used link is used before anyone writes an appeal", async () => {
    moderationApi.checkAppeal.mockRejectedValue(
      new RestApiError(400, {
        code: "BAD_REQUEST",
        message: "This appeal link has already been used.",
      }),
    );
    await renderWithProviders(<AppealPage />, { initialPath: "/appeal?token=used-token" });

    expect(
      await screen.findByRole("heading", { name: m.appeal_invalid_title() }),
    ).toBeInTheDocument();
    expect(screen.getByText(m.api_error_appeal_used())).toBeInTheDocument();
    expect(reasonField()).not.toBeInTheDocument();
  });

  it.each([
    ["a spent budget", new RestApiError(429, { code: "TOO_MANY_REQUESTS", message: "Slow down." })],
    ["maintenance", new RestApiError(503, { code: "SERVICE_UNAVAILABLE", message: "Paused." })],
    ["no session", new RestApiError(401, { code: "UNAUTHORIZED", message: "Unauthorized" })],
    ["no connection", new RestUnreachableError("Failed to fetch")],
  ])("still offers the form when the check fails for %s", async (_reason, error) => {
    moderationApi.checkAppeal.mockRejectedValue(error);
    await renderWithProviders(<AppealPage />, { initialPath: "/appeal?postId=post-1" });

    expect(await screen.findByLabelText(m.appeal_field_reason())).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("never takes the form away from someone typing when the connection or the tab comes back", async () => {
    onTestFinished(() => {
      onlineManager.setOnline(true);
      focusManager.setFocused(undefined);
    });
    onlineManager.setOnline(false);
    moderationApi.checkAppeal.mockRejectedValueOnce(new RestUnreachableError("Failed to fetch"));
    // The app's own defaults: the shared test client turns every refetch off.
    await renderWithProviders(<AppealPage />, {
      initialPath: "/appeal?token=some-token",
      queryClient: new QueryClient(),
    });
    const field = await screen.findByLabelText(m.appeal_field_reason());
    await userEvent.setup().type(field, "It was a joke");

    // A second check would never answer, so it would leave the page without its form.
    moderationApi.checkAppeal.mockReturnValue(new Promise(() => {}));
    await act(async () => {
      onlineManager.setOnline(true);
      focusManager.setFocused(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(field).toBeInTheDocument();
    expect(field).toHaveValue("It was a joke");
  });
});

describe("AppealPage — the other card states", () => {
  it("shows the missing-identifier card when the URL carries neither a token nor a postId", async () => {
    await renderWithProviders(<AppealPage />, { initialPath: "/appeal" });

    expect(
      await screen.findByRole("heading", { name: m.appeal_missing_title() }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: m.common_back_to_home() })).toHaveAttribute(
      "href",
      "/",
    );
    expect(screen.queryByLabelText(m.appeal_field_reason())).not.toBeInTheDocument();
  });

  it("shows the form when a postId is present, disabled below the minimum reason length", async () => {
    await renderWithProviders(<AppealPage />, {
      initialPath: "/appeal?postId=post-1",
      signedInAs: true,
    });

    const submit = await screen.findByRole("button", { name: m.appeal_submit() });
    expect(screen.getByRole("heading", { name: m.appeal_title() })).toBeInTheDocument();
    expect(submit).toBeDisabled();

    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(m.appeal_field_reason()), "too short");
    expect(submit).toBeDisabled();

    await user.type(
      await screen.findByLabelText(m.appeal_field_reason()),
      " — now over ten characters",
    );
    expect(submit).toBeEnabled();
  });

  it("counts an emoji as one character, like the server's minimum", async () => {
    await renderWithProviders(<AppealPage />, { initialPath: "/appeal?token=some-token" });

    const field = await screen.findByLabelText(m.appeal_field_reason());
    const user = userEvent.setup();
    // Eighteen UTF-16 units: the server refuses this as too short.
    await user.click(field);
    await user.paste("😀".repeat(9));
    expect(screen.getByRole("button", { name: m.appeal_submit() })).toBeDisabled();

    await user.paste("😀");
    expect(screen.getByRole("button", { name: m.appeal_submit() })).toBeEnabled();
  });

  it("shows the success card once the appeal is submitted, keyed off the postId", async () => {
    moderationApi.openAppeal.mockResolvedValue({ appealId: "appeal-1", status: "open" });
    await renderWithProviders(<AppealPage />, {
      initialPath: "/appeal?postId=post-1",
      signedInAs: true,
    });

    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(m.appeal_field_reason()), "It really wasn't spam");
    await user.click(screen.getByRole("button", { name: m.appeal_submit() }));

    expect(
      await screen.findByRole("heading", { name: m.appeal_success_title() }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(moderationApi.openAppeal).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/api/v1/appeals",
          body: { postId: "post-1", reason: "It really wasn't spam" },
        }),
      ),
    );
  });

  it("shows the invalid-link title for a BAD_REQUEST error on a token link", async () => {
    moderationApi.openAppeal.mockRejectedValue(
      new RestApiError(400, {
        code: "BAD_REQUEST",
        message: "This appeal link is invalid or has expired.",
      }),
    );
    await renderWithProviders(<AppealPage />, { initialPath: "/appeal?token=bad-token" });

    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(m.appeal_field_reason()), "a".repeat(20));
    await user.click(screen.getByRole("button", { name: m.appeal_submit() }));

    expect(
      await screen.findByRole("heading", { name: m.appeal_invalid_title() }),
    ).toBeInTheDocument();
  });

  it("prompts a signed-out appellant to log in on an UNAUTHORIZED error, instead of a generic message", async () => {
    moderationApi.openAppeal.mockRejectedValue(
      new RestApiError(401, { code: "UNAUTHORIZED", message: "Sign in to appeal." }),
    );
    await renderWithProviders(<AppealPage />, {
      initialPath: "/appeal?postId=post-1",
      signedInAs: false,
    });

    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(m.appeal_field_reason()), "a".repeat(20));
    await user.click(screen.getByRole("button", { name: m.appeal_submit() }));

    expect(
      await screen.findByRole("heading", { name: m.appeal_error_title() }),
    ).toBeInTheDocument();
    // Signing in comes back to this appeal.
    expect(screen.getByRole("link", { name: m.auth_log_in() })).toHaveAttribute(
      "href",
      `/login?redirect=${encodeURIComponent("/appeal?postId=post-1")}`,
    );
  });

  it("never copies an appeal token into the login link", async () => {
    moderationApi.openAppeal.mockRejectedValue(
      new RestApiError(401, { code: "UNAUTHORIZED", message: "Sign in to appeal." }),
    );
    await renderWithProviders(<AppealPage />, {
      initialPath: "/appeal?token=s3cret&postId=post-1",
      signedInAs: false,
    });

    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(m.appeal_field_reason()), "a".repeat(20));
    await user.click(screen.getByRole("button", { name: m.appeal_submit() }));

    expect(await screen.findByRole("link", { name: m.auth_log_in() })).toHaveAttribute(
      "href",
      "/login",
    );
  });

  it("shows the error's own message when the signed-in appellant is not the post's author (403)", async () => {
    // `fromRemovedPostStub` in packages/api/src/appeal-intake.ts refuses a non-author with FORBIDDEN.
    moderationApi.openAppeal.mockRejectedValue(
      new RestApiError(403, {
        code: "FORBIDDEN",
        message: "You can only appeal your own posts.",
      }),
    );
    await renderWithProviders(<AppealPage />, {
      initialPath: "/appeal?postId=post-1",
      signedInAs: true,
    });

    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(m.appeal_field_reason()), "a".repeat(20));
    await user.click(screen.getByRole("button", { name: m.appeal_submit() }));

    expect(await screen.findByRole("alert")).toHaveTextContent(m.appeal_error_title());
    expect(screen.getByText(m.api_error_appeal_not_yours())).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: m.auth_log_in() })).not.toBeInTheDocument();
  });

  it("shows the server's reason when the action was already appealed", async () => {
    // The refusal `refusalExpression` in appeal-intake.ts raises as BAD_REQUEST.
    const message = "This action has already been appealed, and the review is final.";
    moderationApi.openAppeal.mockRejectedValue(
      new RestApiError(400, { code: "BAD_REQUEST", message }),
    );
    await renderWithProviders(<AppealPage />, { initialPath: "/appeal?token=used-token" });

    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(m.appeal_field_reason()), "a".repeat(20));
    await user.click(screen.getByRole("button", { name: m.appeal_submit() }));

    expect(
      await screen.findByRole("heading", { name: m.appeal_invalid_title() }),
    ).toBeInTheDocument();
    expect(screen.getByText(m.api_error_appeal_final())).toBeInTheDocument();
  });

  it("says to wait when the appeal budget is spent (429)", async () => {
    const message = "Too many requests. Try again later.";
    moderationApi.openAppeal.mockRejectedValue(
      new RestApiError(429, { code: "TOO_MANY_REQUESTS", message }),
    );
    await renderWithProviders(<AppealPage />, { initialPath: "/appeal?token=some-token" });

    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(m.appeal_field_reason()), "a".repeat(20));
    await user.click(screen.getByRole("button", { name: m.appeal_submit() }));

    expect(await screen.findByRole("alert")).toHaveTextContent(m.appeal_error_title());
    expect(screen.getByText(m.api_error_too_fast(), { exact: false })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: m.auth_log_in() })).not.toBeInTheDocument();
  });

  it("keeps the form and the typed reason after a failure that is not the link's fault, so the person can submit again", async () => {
    moderationApi.openAppeal.mockRejectedValueOnce(
      new RestApiError(503, { code: "SERVICE_UNAVAILABLE", message: "Try again soon." }),
    );
    moderationApi.openAppeal.mockResolvedValueOnce({ appealId: "appeal-1", status: "open" });
    await renderWithProviders(<AppealPage />, { initialPath: "/appeal?token=some-token" });

    const user = userEvent.setup();
    const reason = "It was a misunderstanding";
    await user.type(await screen.findByLabelText(m.appeal_field_reason()), reason);
    await user.click(screen.getByRole("button", { name: m.appeal_submit() }));

    expect(await screen.findByRole("alert")).toHaveTextContent(m.api_error_unavailable());
    expect(screen.getByLabelText(m.appeal_field_reason())).toHaveValue(reason);
    const submit = screen.getByRole("button", { name: m.appeal_submit() });
    expect(submit).toBeEnabled();

    await user.click(submit);
    expect(
      await screen.findByRole("heading", { name: m.appeal_success_title() }),
    ).toBeInTheDocument();
  });

  it("falls back to the generic body when the error says nothing more useful", async () => {
    moderationApi.openAppeal.mockRejectedValue(
      new RestApiError(500, { code: "INTERNAL_SERVER_ERROR", message: "" }),
    );
    await renderWithProviders(<AppealPage />, { initialPath: "/appeal?token=some-token" });

    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(m.appeal_field_reason()), "a".repeat(20));
    await user.click(screen.getByRole("button", { name: m.appeal_submit() }));

    expect(await screen.findByText(m.appeal_error_body())).toBeInTheDocument();
  });

  it("clears the reason draft on a successful submission, through the active Provider store", async () => {
    moderationApi.openAppeal.mockResolvedValue({ appealId: "appeal-1", status: "open" });
    const { store } = await renderWithProviders(<AppealPage />, {
      initialPath: "/appeal?postId=post-1",
      signedInAs: true,
    });

    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(m.appeal_field_reason()), "It really wasn't spam");
    await waitFor(() => expect(store.get(appealReasonAtom)).toBe("It really wasn't spam"));

    await user.click(screen.getByRole("button", { name: m.appeal_submit() }));
    await screen.findByRole("heading", { name: m.appeal_success_title() });

    // The reset lands in the same Provider store that mounted the page (a
    // module-scope write would miss it and this assertion would hang on the
    // stale draft).
    await waitFor(() => expect(store.get(appealReasonAtom)).toBe(""));
  });

  /**
   * `AppealPage`'s only real logic is `key={identifier}` (appeal-page.tsx),
   * documented as making a submitted state from one link not greet the next
   * link's form. Every other test here renders at a fixed `initialPath`, so
   * this is the one place that actually navigates between two identifiers —
   * dropping the `key` would leave this on the success card.
   */
  it("remounts fresh when the identifier changes, dropping a prior submission's success state", async () => {
    moderationApi.openAppeal.mockResolvedValue({ appealId: "appeal-1", status: "open" });
    const { router, store } = await renderWithProviders(<AppealPage />, {
      initialPath: "/appeal?postId=post-1",
      signedInAs: true,
    });

    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(m.appeal_field_reason()), "It really wasn't spam");
    await user.click(screen.getByRole("button", { name: m.appeal_submit() }));
    expect(
      await screen.findByRole("heading", { name: m.appeal_success_title() }),
    ).toBeInTheDocument();

    await act(async () => {
      await router.navigate({ to: "/appeal", search: { postId: "post-2" } });
    });

    // The remount is what's under test here — the card state is what
    // `key={identifier}` actually owns, and it's what a real link swap depends
    // on (the mutation observer's own `isSuccess`, which unmount/remount does
    // reset). The reason draft was cleared by the first submission's success
    // (see the dedicated draft-reset test), so the fresh form starts blank.
    expect(await screen.findByRole("heading", { name: m.appeal_title() })).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: m.appeal_success_title() }),
    ).not.toBeInTheDocument();
    expect(store.get(appealReasonAtom)).toBe("");
  });
});

/**
 * The preview is context for the form, never a precondition for it — so what
 * these pin is as much what it does NOT do (ask anything while signed out,
 * stand between a banned appellant and the form) as what it renders.
 */
describe("AppealPage — the removed post preview", () => {
  const attachment = {
    id: "att-1",
    url: "/media/posts/author-1/post-1/att-1.png",
    position: 0,
    contentType: "image/png",
    byteSize: 24,
    width: 64,
    height: 64,
  };

  it("shows the removed post's text, images and reason above the form", async () => {
    moderationApi.previewAppeal.mockResolvedValue({
      post: {
        id: "post-1",
        content: "the removed words",
        createdAt: new Date().toISOString(),
        removedReason: "spam",
        attachments: [attachment],
      },
    });
    await renderWithProviders(<AppealPage />, {
      initialPath: "/appeal?postId=post-1",
      signedInAs: true,
    });

    expect(await screen.findByText("the removed words")).toHaveAttribute("dir", "auto");
    expect(moderationApi.previewAppeal).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/api/v1/appeals/previews",
        query: { postId: "post-1" },
      }),
    );
    expect(screen.getByAltText(m.post_attachment_alt({ position: "1" }))).toHaveAttribute(
      "src",
      attachment.url,
    );
    expect(screen.getByText(m.appeal_preview_reason({ reason: "spam" }))).toBeInTheDocument();
    // The form is still the point of the page.
    expect(screen.getByLabelText(m.appeal_field_reason())).toHaveAttribute("dir", "auto");
  });

  it("names an image-only post as having no text instead of rendering an empty line", async () => {
    moderationApi.previewAppeal.mockResolvedValue({
      post: {
        id: "post-1",
        content: "",
        createdAt: new Date().toISOString(),
        removedReason: "spam",
        attachments: [attachment],
      },
    });
    await renderWithProviders(<AppealPage />, {
      initialPath: "/appeal?postId=post-1",
      signedInAs: true,
    });

    expect(await screen.findByText(m.appeal_preview_no_text())).toBeInTheDocument();
    expect(screen.getByAltText(m.post_attachment_alt({ position: "1" }))).toBeInTheDocument();
  });

  it("asks for nothing while signed out, and leaves the form working", async () => {
    await renderWithProviders(<AppealPage />, { initialPath: "/appeal?token=some-token" });

    expect(await screen.findByLabelText(m.appeal_field_reason())).toBeInTheDocument();
    expect(screen.queryByText(m.appeal_preview_title())).not.toBeInTheDocument();
    // The preview route is session-gated: a signed-out visitor holding a
    // suspension or ban link would only ever get UNAUTHORIZED back.
    expect(moderationApi.previewAppeal).not.toHaveBeenCalled();
  });

  it("renders no preview for an action with no post behind it", async () => {
    moderationApi.previewAppeal.mockResolvedValue({ post: null });
    await renderWithProviders(<AppealPage />, {
      initialPath: "/appeal?token=some-token",
      signedInAs: true,
    });
    await waitFor(() =>
      expect(moderationApi.previewAppeal).toHaveBeenCalledWith(
        expect.objectContaining({ query: { token: "some-token" } }),
      ),
    );

    expect(await screen.findByRole("heading", { name: m.appeal_title() })).toBeInTheDocument();
    expect(screen.queryByText(m.appeal_preview_title())).not.toBeInTheDocument();
  });
});
