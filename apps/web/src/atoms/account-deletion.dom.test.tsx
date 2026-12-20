import { afterEach, describe, expect, it, vi } from "vitest";
import { useAtomValue } from "jotai";
import { toast } from "sonner";
import { DELETION_CANCELLED_COOKIE } from "@my-tuums/auth/rules";
import { renderWithProviders } from "@/test/render";
import { m } from "@/paraglide/messages.js";
import { confirmationMatches, deletionCancelledNoticeEffect } from "./account-deletion";

function Probe() {
  useAtomValue(deletionCancelledNoticeEffect);
  return null;
}

const clearCookie = () => {
  document.cookie = `${DELETION_CANCELLED_COOKIE}=; Max-Age=0; path=/`;
};
afterEach(() => {
  clearCookie();
  vi.restoreAllMocks();
});

describe("the cancelled-deletion notice", () => {
  it("says so once after a sign-in that cancelled it, and clears the marker", async () => {
    const success = vi.spyOn(toast, "success").mockReturnValue("t");
    document.cookie = `${DELETION_CANCELLED_COOKIE}=1; path=/`;
    await renderWithProviders(<Probe />, { signedInAs: true });
    expect(success).toHaveBeenCalledWith(m.account_deletion_cancelled(), expect.anything());
    expect(document.cookie).not.toContain(DELETION_CANCELLED_COOKIE);
  });

  it("stays silent on an ordinary sign-in and for a signed-out visitor", async () => {
    const success = vi.spyOn(toast, "success").mockReturnValue("t");
    await renderWithProviders(<Probe />, { signedInAs: true });
    document.cookie = `${DELETION_CANCELLED_COOKIE}=1; path=/`;
    await renderWithProviders(<Probe />);
    expect(success).not.toHaveBeenCalled();
  });
});

describe("confirmationMatches", () => {
  it.each([
    ["@Gab", "gab", true],
    ["  gab ", "gab", true],
    ["gabb", "gab", false],
    ["", "gab", false],
    ["Gab@Example.com", "gab@example.com", true],
  ])("%j against %j", (typed, target, expected) => {
    expect(confirmationMatches(typed, target)).toBe(expected);
  });
});
