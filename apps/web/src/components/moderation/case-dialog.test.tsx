import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, useAtomValue } from "jotai";
import { EDIT_HISTORY_CASE_LIMIT } from "@my-tuums/api/constants";
import {
  createTestQueryClient,
  makeAuthor,
  makeCaseReports,
  makeModerationCaseDetail,
  makeModerationReport,
  makeUserModerationCaseDetail,
} from "@/test/factories";
import { queryFixtures } from "@/test/query-fixtures";
import { renderWithProviders } from "@/test/render";
import { CaseDialog } from "@/components/moderation/case-dialog";
import { caseDialogAtom, DEFAULT_SUSPENSION_SECONDS, type CaseRef } from "@/atoms/moderation";
import { RestApiError } from "@/api/rest-client";
import { moderationCaseQueryOptions } from "@/lib/query-definitions";
import { formatDateTime, formatRelativeTime } from "@/lib/format";
import type { ModerationCaseDetail } from "@/lib/api-types";
import { getLocale } from "@/paraglide/runtime.js";
import { m } from "@/paraglide/messages.js";
import { installModerationRest, moderationApi } from "@/test/moderation-rest";

// The dialog's buttons call the moderation REST routes through `moderationApi`;
// the case itself is seeded straight into the query cache.
installModerationRest();

beforeEach(() => {
  vi.clearAllMocks();
});

/** Renders the dialog with `detail` already seeded, so `CaseBody` mounts synchronously. */
async function renderCase(target: CaseRef, detail: ReturnType<typeof makeModerationCaseDetail>) {
  const queryClient = createTestQueryClient();
  queryFixtures(queryClient).moderation.case(target, detail);
  return renderWithProviders(<CaseDialog target={target} onClose={() => {}} />, {
    queryClient,
    signedInAs: { role: "moderator" },
  });
}

/** One open report — the dismiss action is gated on these, so dismiss tests seed one. */
function makeOpenReport() {
  return makeModerationReport();
}

it.each([
  [500, true],
  [403, false],
])("after a refresh answered %i, the open case stays: %s", async (status, kept) => {
  const target: CaseRef = { targetType: "post", targetId: "post-1" };
  const { queryClient } = await renderCase(
    target,
    makeModerationCaseDetail({ id: "post-1", content: "The reported text" }),
  );
  await queryFixtures(queryClient).query.error(
    moderationCaseQueryOptions(target).queryKey,
    new RestApiError(status, {
      code: status === 403 ? "FORBIDDEN" : "INTERNAL_SERVER_ERROR",
      message: "Refresh failed.",
    }),
  );

  expect(await screen.findByRole("alert")).toHaveTextContent(m.moderation_case_error());
  if (kept) expect(screen.getByText("The reported text")).toBeInTheDocument();
  else expect(screen.queryByText("The reported text")).not.toBeInTheDocument();
});

describe("CaseDialog — mention rendering", () => {
  it("links mentions in the raw post content shown to moderators", async () => {
    const content = "Reported @Alice,\nwith context.";
    const target: CaseRef = { targetType: "post", targetId: "post-1" };
    await renderCase(target, makeModerationCaseDetail({ id: "post-1", content }));

    const mention = screen.getByRole("link", { name: "@Alice" });
    expect(mention).toHaveAttribute("href", "/@alice");
    expect(mention.closest("p")?.textContent).toBe(content);
    // Announced as the link it is, not as a button.
    expect(screen.getByRole("link", { name: m.moderation_case_open_post() })).toHaveAttribute(
      "href",
      "/post/post-1",
    );
  });

  // An image-only post (issue #202) stores `content` as ""; the case view
  // must omit the blank paragraph rather than render empty space above the
  // attachment grid.
  it("omits the content paragraph for an image-only post target", async () => {
    const target: CaseRef = { targetType: "post", targetId: "post-1" };
    const { container } = await renderCase(
      target,
      makeModerationCaseDetail({
        id: "post-1",
        content: "",
        attachments: [
          {
            id: "attachment-1",
            url: "/media/posts/author/post/attachment-1.png",
            position: 0,
            contentType: "image/png",
            byteSize: 24,
            width: 256,
            height: 128,
          },
        ],
      }),
    );

    // The stub-route <p> the test harness renders also matches a bare tag
    // query; the content paragraph is the one carrying `whitespace-pre-line`.
    expect(container.querySelector("p.whitespace-pre-line")).toBeNull();
    expect(screen.getByAltText(m.post_attachment_alt({ position: "1" }))).toBeInTheDocument();
  });
});

// Wave 11A: only the feed laid out Arabic and Hebrew right to left.
it("lets each name and each text choose its own direction, evidence included", async () => {
  const now = new Date();
  const post = makeModerationCaseDetail(
    {
      content: "النص الحالي",
      author: makeAuthor({ name: "ليلى الفارسي" }),
      removedAt: now,
      removedReason: "سبب الحذف!",
      editHistory: [{ content: "النص القديم", createdAt: now }],
      quoted: {
        id: "quoted-1",
        content: "שלום",
        removed: false,
        deleted: false,
        removedReason: null,
        attachments: [],
        author: makeAuthor({ name: "נועם כהן" }),
        editHistory: [],
        editHistoryTruncated: false,
      },
    },
    {
      reports: [makeModerationReport({ snapshotContent: "النص المبلغ عنه" })],
      appeals: [{ id: "appeal-1", reason: "لم أكتب هذا", createdAt: now, status: "open" }],
    },
  );
  const { unmount } = await renderCase({ targetType: "post", targetId: "post-1" }, post);
  for (const text of [
    "ليلى الفارسي",
    "النص الحالي",
    "النص القديم",
    "נועם כהן",
    "שלום",
    "النص المبلغ عنه",
    "لم أكتب هذا",
  ]) {
    expect(screen.getByText(text)).toHaveAttribute("dir", "auto");
  }
  // Inside a translated sentence, isolate marks do what `dir` does on an element.
  expect(screen.getByText(/\u2068سبب الحذف!\u2069/)).toBeInTheDocument();
  unmount();

  await renderCase(
    { targetType: "user", targetId: "user-1" },
    makeUserModerationCaseDetail({ bio: "مطورة ألعاب", banned: true, banReason: "سبب الحظر!" }),
  );
  expect(screen.getByText("مطورة ألعاب")).toHaveAttribute("dir", "auto");
  expect(screen.getByText(/\u2068سبب الحظر!\u2069/)).toBeInTheDocument();
});

describe("CaseDialog — role gating on user actions", () => {
  const target: CaseRef = { targetType: "user", targetId: "user-1" };

  it("hides the Ban action from a moderator", async () => {
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).moderation.case(
      target,
      makeUserModerationCaseDetail({ id: "user-1" }),
    );
    await renderWithProviders(<CaseDialog target={target} onClose={() => {}} />, {
      queryClient,
      signedInAs: { role: "moderator" },
    });

    // Suspend is a moderator action, present either way — asserting it too is
    // what makes "Ban is missing" mean "gated", not "nothing rendered yet".
    expect(await screen.findByRole("button", { name: m.moderation_suspend() })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: m.moderation_ban() })).not.toBeInTheDocument();
  });

  it("shows the Ban action to staff", async () => {
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).moderation.case(
      target,
      makeUserModerationCaseDetail({ id: "user-1" }),
    );
    await renderWithProviders(<CaseDialog target={target} onClose={() => {}} />, {
      queryClient,
      signedInAs: { role: "staff" },
    });

    expect(await screen.findByRole("button", { name: m.moderation_ban() })).toBeInTheDocument();
  });

  it("staff clicking Ban submits the typed reason for the target user", async () => {
    moderationApi.banUser.mockResolvedValue({ userId: "user-1", banned: true });
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).moderation.case(
      target,
      makeUserModerationCaseDetail({ id: "user-1" }),
    );
    await renderWithProviders(<CaseDialog target={target} onClose={() => {}} />, {
      queryClient,
      signedInAs: { role: "staff" },
    });

    const banButton = await screen.findByRole("button", { name: m.moderation_ban() });
    expect(banButton).toBeDisabled();

    const user = userEvent.setup();
    // Both the suspend and ban sections use the same "Reason" label text —
    // `selector` disambiguates by the field this test actually cares about.
    await user.type(
      screen.getByLabelText(m.moderation_ban_reason_label(), { selector: "#case-ban-reason" }),
      "repeat offender",
    );
    expect(banButton).toBeEnabled();
    await user.click(banButton);

    await waitFor(() =>
      expect(moderationApi.banUser).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/api/v1/moderation/users/user-1/bans",
          body: { reason: "repeat offender" },
        }),
      ),
    );
  });
});

describe("CaseDialog — suspend flow", () => {
  const target: CaseRef = { targetType: "user", targetId: "user-1" };

  it("keeps Suspend disabled until a reason is entered, then submits the trimmed reason with the default duration", async () => {
    moderationApi.suspendUser.mockResolvedValue({ userId: "user-1", suspended: true });
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).moderation.case(
      target,
      makeUserModerationCaseDetail({ id: "user-1" }),
    );
    await renderWithProviders(<CaseDialog target={target} onClose={() => {}} />, {
      queryClient,
      signedInAs: { role: "moderator" },
    });

    const suspendButton = await screen.findByRole("button", { name: m.moderation_suspend() });
    expect(suspendButton).toBeDisabled();

    const user = userEvent.setup();
    await user.type(
      screen.getByLabelText(m.moderation_suspend_reason_label(), {
        selector: "#case-suspend-reason",
      }),
      "  repeat spam  ",
    );
    expect(suspendButton).toBeEnabled();
    await user.click(suspendButton);

    // The duration picker's only preset select defaults to
    // `DEFAULT_SUSPENSION_SECONDS` (`atoms/moderation.ts`) — never touched
    // here, so this also pins that default reaching the mutation untouched.
    await waitFor(() =>
      expect(moderationApi.suspendUser).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/api/v1/moderation/users/user-1/suspensions",
          body: { reason: "repeat spam", durationSeconds: DEFAULT_SUSPENSION_SECONDS },
        }),
      ),
    );
  });
});

describe("CaseDialog — a banned target's actions", () => {
  const target: CaseRef = { targetType: "user", targetId: "user-1" };

  it("offers Unsuspend (not Unban) for a time-limited suspension, and hides the suspend/ban forms", async () => {
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).moderation.case(
      target,
      makeUserModerationCaseDetail({
        id: "user-1",
        banned: true,
        banExpires: new Date("2099-01-01T00:00:00.000Z"),
      }),
    );
    await renderWithProviders(<CaseDialog target={target} onClose={() => {}} />, {
      queryClient,
      signedInAs: { role: "staff" },
    });

    expect(
      await screen.findByRole("button", { name: m.moderation_unsuspend() }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: m.moderation_unban() })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: m.moderation_suspend() })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: m.moderation_ban() })).not.toBeInTheDocument();
  });

  it("offers Unban (not Unsuspend) for a permanent ban, and submits the target's id", async () => {
    moderationApi.unbanUser.mockResolvedValue({ userId: "user-1", unbanned: true });
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).moderation.case(
      target,
      makeUserModerationCaseDetail({ id: "user-1", banned: true, banExpires: null }),
    );
    await renderWithProviders(<CaseDialog target={target} onClose={() => {}} />, {
      queryClient,
      signedInAs: { role: "staff" },
    });

    const unbanButton = await screen.findByRole("button", { name: m.moderation_unban() });
    expect(
      screen.queryByRole("button", { name: m.moderation_unsuspend() }),
    ).not.toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(unbanButton);

    await waitFor(() =>
      expect(moderationApi.unbanUser).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/api/v1/moderation/users/user-1/unbans",
          body: {},
        }),
      ),
    );
  });

  // Unban is staff-only server-side (`packages/api/src/rest/moderation/routes.ts`),
  // matching Ban's own gate — a moderator who saw this button would have it
  // 403 on click. This pins the fix, not just the current behaviour.
  it("hides Unban/Unsuspend from a moderator", async () => {
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).moderation.case(
      target,
      makeUserModerationCaseDetail({ id: "user-1", banned: true, banExpires: null }),
    );
    await renderWithProviders(<CaseDialog target={target} onClose={() => {}} />, {
      queryClient,
      signedInAs: { role: "moderator" },
    });

    // Something else on the card must have rendered first — otherwise an
    // absent button just means "nothing painted yet".
    await screen.findByText(m.moderation_case_reports_title());
    expect(screen.queryByRole("button", { name: m.moderation_unban() })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: m.moderation_unsuspend() }),
    ).not.toBeInTheDocument();
  });
});

describe("CaseDialog — post actions", () => {
  it("keeps Remove post disabled until a reason is entered, then submits the trimmed reason", async () => {
    moderationApi.removePost.mockResolvedValue({ postId: "post-1", removed: true });
    const target: CaseRef = { targetType: "post", targetId: "post-1" };
    await renderCase(target, makeModerationCaseDetail({ id: "post-1" }));

    const removeButton = await screen.findByRole("button", { name: m.moderation_remove_submit() });
    expect(removeButton).toBeDisabled();

    const user = userEvent.setup();
    await user.type(screen.getByLabelText(m.moderation_remove_reason_label()), "  spam content  ");
    expect(removeButton).toBeEnabled();
    await user.click(removeButton);

    // The click handler trims before sending — a lone `.mutate` call proves
    // both that the trim happened and that no extra request went out.
    await waitFor(() =>
      expect(moderationApi.removePost).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/api/v1/moderation/posts/post-1/removals",
          body: { reason: "spam content" },
        }),
      ),
    );
    expect(moderationApi.removePost).toHaveBeenCalledTimes(1);
  });

  it("shows Restore instead of the reason form for an already-removed post, and submits its id", async () => {
    moderationApi.restorePost.mockResolvedValue({ postId: "post-1", restored: true });
    const target: CaseRef = { targetType: "post", targetId: "post-1" };
    // The real post-removal state: `removePostEffect` stamps every open report
    // in the same transaction that sets the tombstone, so a removed post has
    // `removedAt` set AND no open reports. Restore must still be reachable —
    // it is report-independent, and this is the only consumer of
    // `restorePostAtom` in the app.
    await renderCase(
      target,
      makeModerationCaseDetail(
        { id: "post-1", removedAt: new Date("2026-01-01T00:00:00.000Z") },
        {
          reports: [
            makeModerationReport({
              resolvedAt: new Date("2026-01-01T00:00:00.000Z"),
              resolvedBy: "moderator-1",
              resolvedOutcome: "actioned",
              resolutionNote: "removed",
            }),
          ],
        },
      ),
    );

    expect(
      screen.queryByRole("button", { name: m.moderation_remove_submit() }),
    ).not.toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: m.moderation_restore_post() }));

    await waitFor(() =>
      expect(moderationApi.restorePost).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/api/v1/moderation/posts/post-1/restorations",
          body: {},
        }),
      ),
    );
  });
});

// Refused, the button used to come back enabled with nothing said.
it.each([
  {
    action: m.moderation_restore_post(),
    api: moderationApi.restorePost,
    error: m.moderation_restore_error(),
    target: { targetType: "post", targetId: "post-1" } satisfies CaseRef,
    detail: makeModerationCaseDetail({ id: "post-1", removedAt: new Date("2026-01-01") }),
  },
  {
    action: m.moderation_unban(),
    api: moderationApi.unbanUser,
    error: m.moderation_unban_error(),
    target: { targetType: "user", targetId: "user-1" } satisfies CaseRef,
    detail: makeUserModerationCaseDetail({ id: "user-1", banned: true, banExpires: null }),
  },
  {
    action: m.moderation_unsuspend(),
    api: moderationApi.unbanUser,
    error: m.moderation_unsuspend_error(),
    target: { targetType: "user", targetId: "user-1" } satisfies CaseRef,
    detail: makeUserModerationCaseDetail({
      id: "user-1",
      banned: true,
      banExpires: new Date("2099-01-01"),
    }),
  },
])("says so when $action fails", async ({ action, api, error, target, detail }) => {
  api.mockRejectedValue(new Error("Refused."));
  const queryClient = createTestQueryClient();
  queryFixtures(queryClient).moderation.case(target, detail);
  await renderWithProviders(<CaseDialog target={target} onClose={() => {}} />, {
    queryClient,
    signedInAs: { role: "staff" },
  });

  await userEvent.setup().click(await screen.findByRole("button", { name: action }));

  expect(await screen.findByText(error)).toHaveRole("alert");
  expect(screen.getByRole("button", { name: action })).toBeEnabled();
});

describe("CaseDialog — dismissing a case", () => {
  it("dismisses with the trimmed note, for either target's outcome/target payload", async () => {
    moderationApi.resolve.mockResolvedValue({
      targetType: "post",
      targetId: "post-1",
      resolved: 1,
    });
    const target: CaseRef = { targetType: "post", targetId: "post-1" };
    await renderCase(
      target,
      makeModerationCaseDetail(
        { id: "post-1" },
        { targetId: "post-1", reports: [makeOpenReport()] },
      ),
    );

    const user = userEvent.setup();
    await user.type(
      screen.getByLabelText(m.moderation_dismiss_note_label()),
      "  not against the rules  ",
    );
    await user.click(await screen.findByRole("button", { name: m.moderation_dismiss() }));

    await waitFor(() =>
      expect(moderationApi.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/api/v1/moderation/cases/post/post-1/resolutions",
          body: { outcome: "dismissed", note: "not against the rules" },
        }),
      ),
    );
  });
});

describe("CaseDialog — a case whose target is gone", () => {
  it("says so and still dismisses by the case's own type and id", async () => {
    moderationApi.resolve.mockResolvedValue({
      targetType: "post",
      targetId: "gone-post",
      resolved: 1,
    });
    const target: CaseRef = { targetType: "post", targetId: "gone-post" };
    await renderCase(target, {
      targetType: "post",
      targetId: "gone-post",
      ...makeCaseReports([makeOpenReport()]),
      appeals: [],
      target: { kind: "unavailable" },
    });

    expect(await screen.findByText(m.moderation_case_target_gone())).toBeInTheDocument();
    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: m.moderation_dismiss() }));

    await waitFor(() =>
      expect(moderationApi.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/api/v1/moderation/cases/post/gone-post/resolutions",
          body: { outcome: "dismissed" },
        }),
      ),
    );
  });

  it("renders no Actions card once every report is closed, since nothing is left to do", async () => {
    const target: CaseRef = { targetType: "post", targetId: "gone-post" };
    await renderCase(target, {
      targetType: "post",
      targetId: "gone-post",
      ...makeCaseReports([
        makeModerationReport({
          resolvedAt: new Date(),
          resolvedBy: "moderator-1",
          resolvedOutcome: "dismissed",
        }),
      ]),
      appeals: [],
      target: { kind: "unavailable" },
    });

    expect(await screen.findByText(m.moderation_case_target_gone())).toBeInTheDocument();
    expect(screen.getByText(m.moderation_case_reports_title())).toBeInTheDocument();
    expect(screen.queryByText(m.moderation_actions_title())).not.toBeInTheDocument();
  });
});

describe("CaseDialog — gating Dismiss on open reports", () => {
  const target: CaseRef = { targetType: "post", targetId: "post-1" };

  it("hides only the Dismiss action when every report is resolved, keeping the target action", async () => {
    await renderCase(
      target,
      makeModerationCaseDetail(
        { id: "post-1" },
        {
          reports: [
            makeModerationReport({
              resolvedAt: new Date(),
              resolvedBy: "moderator-1",
              resolvedOutcome: "actioned",
              resolutionNote: "removed",
            }),
          ],
        },
      ),
    );

    expect(await screen.findByText(m.moderation_case_reports_title())).toBeInTheDocument();
    // The card stays: the target action (Remove) is report-independent and must
    // remain reachable. Only the dismiss — whose whole job is stamping reports —
    // is withheld when there is nothing open to stamp (issue #59's no-op resolve).
    expect(screen.getByText(m.moderation_actions_title())).toBeInTheDocument();
    expect(screen.getByRole("button", { name: m.moderation_remove_submit() })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: m.moderation_dismiss() })).not.toBeInTheDocument();
  });

  it("keeps Dismiss when at least one report is still open", async () => {
    await renderCase(
      target,
      makeModerationCaseDetail(
        { id: "post-1" },
        {
          reports: [
            makeOpenReport(),
            makeModerationReport({
              resolvedAt: new Date(),
              resolvedBy: "moderator-1",
              resolvedOutcome: "dismissed",
              resolutionNote: null,
            }),
          ],
        },
      ),
    );

    expect(await screen.findByRole("button", { name: m.moderation_dismiss() })).toBeInTheDocument();
  });
});

describe("CaseDialog — a case with more reports than it opens with", () => {
  const target: CaseRef = { targetType: "post", targetId: "post-1" };
  const casePath = "/api/v1/moderation/cases/post/post-1";
  const resolved = { resolvedAt: new Date(), resolvedOutcome: "dismissed" };
  const loadMore = () =>
    screen.queryByRole("button", { name: m.moderation_case_reports_load_more() });
  const rows = () => screen.getAllByRole("listitem").length;

  /** Its first page holds two resolved reports; the one open report comes later. */
  const longCase = () =>
    makeModerationCaseDetail(
      { id: "post-1" },
      {
        targetId: "post-1",
        reports: [makeModerationReport(resolved), makeModerationReport(resolved)],
        reportCount: 1004,
        openReportCount: 1,
        reportsNextCursor: "page-2",
      },
    );

  it("counts and closes an open report that is not loaded yet", async () => {
    await renderCase(target, longCase());

    const title = screen.getByText(m.moderation_case_reports_title());
    expect(title).toHaveTextContent(`${m.moderation_case_reports_title()}1`);
    expect(screen.getByRole("button", { name: m.moderation_dismiss() })).toBeInTheDocument();
    expect(
      screen.getByText(m.moderation_case_reports_shown({ shown: "2", total: "1,004" })),
    ).toBeInTheDocument();
  });

  it("appends each page, retries a failed one, and stops at the last", async () => {
    const user = userEvent.setup();
    await renderCase(target, longCase());
    expect(moderationApi.caseReports).not.toHaveBeenCalled();

    moderationApi.caseReports.mockResolvedValueOnce({
      items: [makeModerationReport()],
      nextCursor: "page-3",
    });
    await user.click(loadMore()!);
    await waitFor(() => expect(rows()).toBe(3));

    moderationApi.caseReports.mockRejectedValueOnce(
      new RestApiError(400, { code: "BAD_REQUEST", message: "No." }),
    );
    await user.click(loadMore()!);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      m.moderation_case_reports_more_error(),
    );
    expect(rows()).toBe(3);

    moderationApi.caseReports.mockResolvedValueOnce({
      items: [makeModerationReport()],
      nextCursor: null,
    });
    await user.click(screen.getByRole("button", { name: m.common_try_again() }));
    await waitFor(() => expect(rows()).toBe(4));
    expect(loadMore()).not.toBeInTheDocument();
    // Still there to announce that the last page arrived.
    expect(screen.getByRole("status")).toHaveTextContent(
      m.moderation_case_reports_shown({ shown: "4", total: "1,004" }),
    );
    expect(moderationApi.caseReports.mock.calls.map(([request]) => request)).toMatchObject(
      ["page-2", "page-3", "page-3"].map((cursor) => ({
        path: `${casePath}/reports`,
        query: { cursor, limit: "50" },
      })),
    );
  });

  it("drops the loaded pages once the case is resolved", async () => {
    const user = userEvent.setup();
    await renderCase(target, longCase());
    moderationApi.caseReports.mockResolvedValueOnce({
      items: [makeModerationReport()],
      nextCursor: null,
    });
    await user.click(loadMore()!);
    await waitFor(() => expect(rows()).toBe(3));

    moderationApi.resolve.mockResolvedValue({
      targetType: "post",
      targetId: "post-1",
      resolved: 1,
    });
    moderationApi.case.mockResolvedValue({ ...longCase(), openReportCount: 0 });
    await user.click(screen.getByRole("button", { name: m.moderation_dismiss() }));

    await waitFor(() => expect(rows()).toBe(2));
    expect(loadMore()).toBeEnabled();
    expect(moderationApi.caseReports).toHaveBeenCalledTimes(1);
  });

  it("shows none of them on another case", async () => {
    const user = userEvent.setup();
    const other: CaseRef = { targetType: "post", targetId: "post-2" };
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).moderation.case(target, longCase());
    queryFixtures(queryClient).moderation.case(other, longCase());
    const store = createStore();
    store.set(caseDialogAtom, target);
    function OpenCase() {
      const open = useAtomValue(caseDialogAtom);
      return open && <CaseDialog target={open} onClose={() => {}} />;
    }
    await renderWithProviders(<OpenCase />, {
      store,
      queryClient,
      signedInAs: { role: "moderator" },
    });
    moderationApi.caseReports.mockResolvedValueOnce({
      items: [makeModerationReport()],
      nextCursor: null,
    });
    await user.click(loadMore()!);
    await waitFor(() => expect(rows()).toBe(3));

    act(() => store.set(caseDialogAtom, other));
    expect(rows()).toBe(2);
    expect(loadMore()).toBeInTheDocument();
  });
});

describe("CaseDialog — appeal review", () => {
  const target: CaseRef = { targetType: "user", targetId: "user-1" };

  it("renders Uphold/Overturn for an open appeal and submits the outcome", async () => {
    moderationApi.reviewAppeal.mockResolvedValue({
      appealId: "appeal-1",
      status: "overturned",
    });
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).moderation.case(
      target,
      makeUserModerationCaseDetail(
        { id: "user-1" },
        {
          appeals: [
            { id: "appeal-1", reason: "It wasn't me", createdAt: new Date(), status: "open" },
          ],
        },
      ),
    );
    await renderWithProviders(<CaseDialog target={target} onClose={() => {}} />, {
      queryClient,
      signedInAs: { role: "moderator" },
    });

    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: m.moderation_case_appeal_overturn() }),
    );

    await waitFor(() =>
      expect(moderationApi.reviewAppeal).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/api/v1/appeals/appeal-1/reviews",
          body: { outcome: "overturned" },
        }),
      ),
    );
  });

  it("hides the review actions once the appeal is no longer open", async () => {
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).moderation.case(
      target,
      makeUserModerationCaseDetail(
        { id: "user-1" },
        {
          appeals: [
            {
              id: "appeal-1",
              reason: "It wasn't me",
              createdAt: new Date(),
              status: "overturned",
            },
          ],
        },
      ),
    );
    await renderWithProviders(<CaseDialog target={target} onClose={() => {}} />, {
      queryClient,
      signedInAs: { role: "moderator" },
    });

    expect(await screen.findByText(m.moderation_appeal_status_overturned())).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: m.moderation_case_appeal_overturn() }),
    ).not.toBeInTheDocument();
  });
});

describe("CaseDialog — two open appeals on one case", () => {
  // Two control families can be appealed against one target at once (a ban
  // and a role change), so the dialog renders two review sections. Each needs
  // its own note draft and its own mutation state — a shared slot would submit
  // whichever text was typed last with whichever decision was clicked first,
  // and light both sections' success alerts off one review.
  const target: CaseRef = { targetType: "user", targetId: "user-1" };

  async function renderTwoOpenAppeals() {
    moderationApi.reviewAppeal.mockResolvedValue({
      appealId: "appeal-1",
      status: "upheld",
    });
    const detail = makeUserModerationCaseDetail(
      { id: "user-1" },
      {
        appeals: [
          { id: "appeal-1", reason: "The ban was unfair", createdAt: new Date(), status: "open" },
          { id: "appeal-2", reason: "The role was mine", createdAt: new Date(), status: "open" },
        ],
      },
    );
    // A recorded review invalidates the case query; the refetch must resolve
    // to the same detail so the success alert survives the sweep it triggers.
    moderationApi.case.mockResolvedValue(detail);
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).moderation.case(target, detail);
    return renderWithProviders(<CaseDialog target={target} onClose={() => {}} />, {
      queryClient,
      signedInAs: { role: "moderator" },
    });
  }

  it("renders two independent note fields with unique ids", async () => {
    await renderTwoOpenAppeals();

    const noteFields = await screen.findAllByLabelText(m.moderation_case_appeal_note_label());
    expect(noteFields).toHaveLength(2);
    expect(noteFields[0].id).not.toBe(noteFields[1].id);
  });

  it("does not leak a note typed for one appeal into the other's draft", async () => {
    await renderTwoOpenAppeals();

    const user = userEvent.setup();
    const noteFields = await screen.findAllByLabelText(m.moderation_case_appeal_note_label());
    await user.type(noteFields[0], "the ban was excessive");

    expect(noteFields[0]).toHaveValue("the ban was excessive");
    expect(noteFields[1]).toHaveValue("");
  });

  it("submits each section's own note with its own appeal id", async () => {
    await renderTwoOpenAppeals();

    const user = userEvent.setup();
    const noteFields = await screen.findAllByLabelText(m.moderation_case_appeal_note_label());
    await user.type(noteFields[1], "granted back then");
    // DOM order matches the `appeals` array (rendered newest-first upstream),
    // so the second section is appeal-2.
    const overturnButtons = await screen.findAllByRole("button", {
      name: m.moderation_case_appeal_overturn(),
    });
    await user.click(overturnButtons[1]);

    await waitFor(() =>
      expect(moderationApi.reviewAppeal).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/api/v1/appeals/appeal-2/reviews",
          body: { outcome: "overturned", note: "granted back then" },
        }),
      ),
    );
  });

  it("marks only the reviewed appeal as done", async () => {
    await renderTwoOpenAppeals();

    const user = userEvent.setup();
    const overturnButtons = await screen.findAllByRole("button", {
      name: m.moderation_case_appeal_overturn(),
    });
    await user.click(overturnButtons[0]);

    await waitFor(() =>
      expect(moderationApi.reviewAppeal).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/api/v1/appeals/appeal-1/reviews",
          body: { outcome: "overturned" },
        }),
      ),
    );
    await waitFor(() =>
      expect(screen.getAllByText(m.moderation_case_appeal_done())).toHaveLength(1),
    );
  });
});

describe("CaseDialog — edit history", () => {
  it("lists every superseded version newest-first when the post was edited, and the header carries the edited marker", async () => {
    const created = new Date(Date.now() - 3 * 60_000);
    const older = new Date(Date.now() - 2 * 60_000);
    const newer = new Date(Date.now() - 60_000);
    const target: CaseRef = { targetType: "post", targetId: "post-1" };
    await renderCase(
      target,
      makeModerationCaseDetail({
        id: "post-1",
        content: "current text",
        createdAt: created,
        editedAt: newer,
        editHistory: [
          { content: "second version", createdAt: newer },
          { content: "original wording", createdAt: older },
        ],
      }),
    );

    // The section exists and the server's order is preserved: the version
    // replaced last reads first, the original below it.
    expect(screen.getByText(m.moderation_case_edit_history_title())).toBeInTheDocument();
    const second = screen.getByText("second version");
    const original = screen.getByText("original wording");
    expect(second.compareDocumentPosition(original)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    // Each version says when it was replaced, the same relative-time + title
    // pairing the reports section uses.
    const replaced = screen.getByText(
      m.moderation_case_edit_history_replaced({
        time: formatRelativeTime(older, getLocale(), m.post_just_now()),
      }),
    );
    expect(replaced).toHaveAttribute("title", formatDateTime(older, getLocale()));

    // The header timestamps keep the hover-exact instant this view had before
    // its timestamps moved into `PostTimestamps`: a relative label still
    // reveals the full date and time on hover, on the creation time and the
    // edited marker both.
    const createdLabel = screen.getByText(
      formatRelativeTime(created, getLocale(), m.post_just_now()),
    );
    expect(createdLabel).toHaveAttribute("title", formatDateTime(created, getLocale()));
    const editedMarker = screen.getByText(
      m.post_edited({ time: formatRelativeTime(newer, getLocale(), m.post_just_now()) }),
    );
    expect(editedMarker).toHaveAttribute("title", formatDateTime(newer, getLocale()));
  });

  it("renders no history section for a never-edited post", async () => {
    const target: CaseRef = { targetType: "post", targetId: "post-2" };
    await renderCase(target, makeModerationCaseDetail({ id: "post-2" }));

    expect(screen.queryByText(m.moderation_case_edit_history_title())).not.toBeInTheDocument();
  });

  // The quoted original of a quote target can be rewritten by its author
  // after being quoted. The report snapshots cover the quoter's text only,
  // so the original's own history is the one record of the wording that was
  // amplified — the case view must render it inside the quoted box.
  it("lists the quoted original's superseded versions inside the quoted box, beside its current text", async () => {
    const replacedAt = new Date(Date.now() - 60_000);
    const target: CaseRef = { targetType: "post", targetId: "post-1" };
    await renderCase(
      target,
      makeModerationCaseDetail({
        id: "post-1",
        content: "look what they said",
        quotedPostId: "post-original",
        quoted: {
          id: "post-original",
          content: "softened wording",
          removed: false,
          deleted: false,
          removedReason: null,
          attachments: [],
          author: makeAuthor({ id: "author-original", name: "Original Author" }),
          editHistory: [{ content: "the wording that was quoted", createdAt: replacedAt }],
          editHistoryTruncated: false,
        },
      }),
    );

    // Both halves of the evidence render: the live (edited) text the original
    // now carries, and the pre-edit wording the quoter amplified.
    expect(screen.getByText(m.moderation_case_quoted_label())).toBeInTheDocument();
    expect(screen.getByText("softened wording")).toBeInTheDocument();
    expect(screen.getByText("the wording that was quoted")).toBeInTheDocument();
    expect(
      screen.getByText(
        m.moderation_case_edit_history_replaced({
          time: formatRelativeTime(replacedAt, getLocale(), m.post_just_now()),
        }),
      ),
    ).toBeInTheDocument();
    // The quoted history section lives inside the quoted box, after the
    // quoted content — the same reading order the target's own history keeps.
    const quotedBox = screen.getByText(m.moderation_case_quoted_label()).parentElement;
    expect(quotedBox).toContainElement(screen.getByText("the wording that was quoted"));
    expect(
      screen
        .getByText("softened wording")
        .compareDocumentPosition(screen.getByText("the wording that was quoted")),
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("renders no history inside the quoted box when the quoted original was never edited", async () => {
    const target: CaseRef = { targetType: "post", targetId: "post-1" };
    await renderCase(
      target,
      makeModerationCaseDetail({
        id: "post-1",
        quotedPostId: "post-original",
        quoted: {
          id: "post-original",
          content: "stable wording",
          removed: false,
          deleted: false,
          removedReason: null,
          attachments: [],
          author: makeAuthor(),
          editHistory: [],
          editHistoryTruncated: false,
        },
      }),
    );

    expect(screen.getByText("stable wording")).toBeInTheDocument();
    expect(screen.queryByText(m.moderation_case_edit_history_title())).not.toBeInTheDocument();
  });
});

describe("CaseDialog — report snapshots", () => {
  const target: CaseRef = { targetType: "post", targetId: "post-1" };

  // A report raised against wording the author has since rewritten: the
  // snapshot is the reporter's evidence, and the badge says the rewrite
  // landed after the report — together they are why editing under review
  // cannot hide what was judged.
  it("quotes the reported text beside an edited-after-report badge when the post was rewritten", async () => {
    const reportedAt = new Date(Date.now() - 5 * 60_000);
    await renderCase(
      target,
      makeModerationCaseDetail(
        { id: "post-1", content: "innocuous rewrite", editedAt: new Date() },
        {
          reports: [
            makeModerationReport({
              snapshotContent: "the offending wording",
              createdAt: reportedAt,
            }),
          ],
        },
      ),
    );

    expect(
      screen.getByText(m.moderation_case_report_snapshot_title()).nextElementSibling,
    ).toHaveTextContent("the offending wording");
    expect(screen.getByText(m.moderation_case_edited_after_report())).toBeInTheDocument();
  });

  // An unedited post needs no quote — the content card above already says
  // exactly what was reported, and a matching snapshot would say it twice.
  it("renders neither the quote nor the badge when the report matches the live text", async () => {
    await renderCase(
      target,
      makeModerationCaseDetail(
        { id: "post-1", content: "what it says" },
        { reports: [makeModerationReport({ snapshotContent: "what it says" })] },
      ),
    );

    expect(screen.queryByText(m.moderation_case_report_snapshot_title())).not.toBeInTheDocument();
    expect(screen.queryByText(m.moderation_case_edited_after_report())).not.toBeInTheDocument();
  });

  it("says when the history is truncated to the newest versions", async () => {
    await renderCase(
      target,
      makeModerationCaseDetail({
        id: "post-1",
        editedAt: new Date(),
        editHistory: [{ content: "one visible version", createdAt: new Date() }],
        editHistoryTruncated: true,
      }),
    );

    expect(
      screen.getByText(
        m.moderation_case_edit_history_truncated({ count: EDIT_HISTORY_CASE_LIMIT }),
      ),
    ).toBeInTheDocument();
  });
});

/** A reported message as its sender has since deleted it, with the copy one reporter sent. */
function makeMessageCase(
  copy: { body: string; urls: string[] },
  reports: ModerationCaseDetail["reports"] = [],
): ModerationCaseDetail {
  const id = crypto.randomUUID();
  const sender = {
    id: "sender",
    name: "Sender",
    username: "sender",
    displayUsername: "Sender",
    image: null,
  };
  return {
    targetType: "message",
    targetId: id,
    ...makeCaseReports(reports),
    appeals: [],
    target: {
      kind: "message",
      message: {
        id,
        conversationId: "conversation",
        body: "نص الرسالة",
        createdAt: new Date(),
        deletedAt: new Date(),
        sender,
        senderBanned: false,
        senderBanExpires: null,
      },
      sender,
      senderBanned: false,
      senderBanExpires: null,
      evidence: [
        {
          reporterId: "recipient",
          snapshot: {
            version: 2,
            reportedMessageId: id,
            messages: [
              {
                id,
                senderId: "sender",
                senderHandle: "sender",
                body: copy.body,
                createdAt: new Date().toISOString(),
                attachments: copy.urls.map((url, position) => ({
                  id: String(position),
                  kind: "image",
                  url,
                  position,
                  contentType: "image/png",
                  byteSize: 100,
                  width: 2,
                  height: 2,
                  durationMs: null,
                  video: null,
                })),
              },
            ],
          },
        },
      ],
    },
  };
}

it("renders every captured image in a message report, including deleted-message evidence", async () => {
  const urls = ["/media/messages/reported/one.png", "/media/messages/reported/two.png"];
  const detail = makeMessageCase({ body: "שלום", urls });
  await renderCase({ targetType: "message", targetId: detail.targetId }, detail);
  expect(screen.getAllByRole("img").map((image) => image.getAttribute("src"))).toEqual(urls);
  for (const text of ["نص الرسالة", "שלום"]) {
    expect(screen.getByText(text)).toHaveAttribute("dir", "auto");
  }
});

// Wave 12B: a private message was quoted as its stored JSON (the API's half is
// pinned in messages.int.test.ts); one without words must not leave a blank either.
it.each([
  { copy: "its words", body: "reported words", urls: ["/media/a.png"], quoted: "reported words" },
  { copy: "its media", body: "", urls: ["/media/a.png"], quoted: m.messages_preview_photo() },
  { copy: "nothing, once erased", body: "", urls: [], quoted: undefined },
])("quotes a reported message by $copy", async ({ body, urls, quoted }) => {
  const report = makeModerationReport({
    reporterId: "recipient",
    snapshotContent: body,
    snapshotMediaKind: urls.length > 0 ? "image" : null,
  });
  const detail = makeMessageCase({ body, urls }, [report]);
  await renderCase({ targetType: "message", targetId: detail.targetId }, detail);
  expect(screen.getByText(m.moderation_case_reports_title())).toBeInTheDocument();
  const title = screen.queryByText(m.moderation_case_report_snapshot_title());
  expect(title?.nextElementSibling?.textContent).toBe(quoted);
});
