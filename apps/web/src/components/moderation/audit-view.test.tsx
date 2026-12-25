import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import { createTestQueryClient, makeAuditEntry, makeAuthor } from "@/test/factories";
import { queryFixtures } from "@/test/query-fixtures";
import { renderWithProviders } from "@/test/render";
import { AuditView } from "@/components/moderation/audit-view";
import { m } from "@/paraglide/messages.js";

/**
 * Pure query component — no mutation buttons here, so unlike the rest of the
 * moderation views this file needs no REST fake: the audit
 * log is always seeded straight into the cache, and `refetchOnMount: false`
 * (see `test/render.tsx`) means it's never actually fetched.
 */
describe("AuditView", () => {
  it("renders an actioned entry with its actor and target", async () => {
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).moderation.auditLog([
      {
        items: [
          makeAuditEntry({
            action: "user_banned",
            reason: "repeat harassment",
            actor: {
              id: "mod-1",
              name: "Sam Moderator",
              username: "sammod",
              displayUsername: "SamMod",
              image: null,
            },
            targetUser: {
              id: "user-1",
              name: "Bad Actor",
              username: "badactor",
              displayUsername: "BadActor",
              image: null,
            },
          }),
        ],
        nextCursor: null,
      },
    ]);
    await renderWithProviders(<AuditView />, { queryClient, signedInAs: { role: "staff" } });

    expect(await screen.findByText(m.moderation_action_user_banned())).toBeInTheDocument();
    expect(screen.getByText("repeat harassment")).toBeInTheDocument();
    expect(screen.getByText("Sam Moderator")).toBeInTheDocument();
    expect(screen.getByText("Bad Actor")).toBeInTheDocument();
    expect(screen.getByText("@sammod")).toBeInTheDocument();
    expect(screen.getByText("@badactor")).toBeInTheDocument();
  });

  it("renders a system actor and a post target as the dash and the truncated post id", async () => {
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).moderation.auditLog([
      {
        items: [
          makeAuditEntry({
            action: "post_restored",
            actorId: null,
            actor: null,
            targetType: "post",
            targetPostId: "0123456789abcdef0123456789abcdef",
            targetUserId: null,
            targetUser: null,
          }),
        ],
        nextCursor: null,
      },
    ]);
    await renderWithProviders(<AuditView />, { queryClient, signedInAs: { role: "staff" } });

    expect(await screen.findByText(m.moderation_action_post_restored())).toBeInTheDocument();
    // The actor cell reads "—" for a null actor (a deleted account, or a
    // system-triggered action); the target cell reads the post id's first 8
    // characters rather than "—", since a post id IS on the row.
    expect(screen.getByText(m.moderation_audit_none())).toBeInTheDocument();
    expect(
      screen.getByText(
        m.moderation_audit_post({ id: "0123456789abcdef0123456789abcdef".slice(0, 8) }),
      ),
    ).toBeInTheDocument();
  });

  // Wave 9C: the API sent these fields and the log showed none of them.
  it("says which role, how long and which outcome each action recorded", async () => {
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).moderation.auditLog([
      {
        items: [
          makeAuditEntry({
            action: "role_changed",
            details: { oldRole: "user", newRole: "moderator" },
          }),
          makeAuditEntry({ action: "user_suspended", details: { durationSeconds: 7 * 86_400 } }),
          // Not one of the case dialog's choices: the API takes any length.
          makeAuditEntry({ action: "user_suspended", details: { durationSeconds: 25 * 3_600 } }),
          makeAuditEntry({ action: "case_resolved", details: { outcome: "dismissed" } }),
          makeAuditEntry({ action: "appeal_resolved", details: { outcome: "overturned" } }),
        ],
        nextCursor: null,
      },
    ]);
    await renderWithProviders(<AuditView />, { queryClient, signedInAs: { role: "staff" } });

    await screen.findByText(m.moderation_action_role_changed());
    const rows = screen.getAllByRole("row").slice(1);
    const recorded = [
      "Moderator (was User)",
      "7 days",
      "25 hours",
      m.moderation_report_resolved_dismissed(),
      m.moderation_appeal_status_overturned(),
    ];
    expect(rows).toHaveLength(recorded.length);
    recorded.forEach((text, index) => expect(rows[index]).toHaveTextContent(text));
  });

  // Wave 11A: only the feed laid out Arabic and Hebrew right to left.
  it("lets the reason and the names each choose their own direction", async () => {
    const queryClient = createTestQueryClient();
    const [reason, actor, target] = ["تكرار التحرش!", "נועם כהן", "ليلى الفارسي"];
    const entry = makeAuditEntry({
      reason,
      actor: makeAuthor({ name: actor }),
      targetUser: makeAuthor({ name: target }),
    });
    queryFixtures(queryClient).moderation.auditLog([{ items: [entry], nextCursor: null }]);
    await renderWithProviders(<AuditView />, { queryClient, signedInAs: { role: "staff" } });

    for (const text of [reason, actor, target]) {
      expect(await screen.findByText(text)).toHaveAttribute("dir", "auto");
    }
  });

  // Wave 9C: a two-line clamp cut the reason off, with no way to read the rest.
  // jsdom has no layout, so the class is all a unit test can see of it.
  it("shows the whole reason", async () => {
    const queryClient = createTestQueryClient();
    queryFixtures(queryClient).moderation.auditLog([
      { items: [makeAuditEntry({ reason: "repeat harassment ".repeat(50) })], nextCursor: null },
    ]);
    await renderWithProviders(<AuditView />, { queryClient, signedInAs: { role: "staff" } });

    expect((await screen.findByText(/repeat harassment/)).className).not.toContain("line-clamp");
  });
});
