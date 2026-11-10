import { describe, expect, it } from "vitest";
import {
  APPEALABLE_ACTIONS,
  INVERSE_ACTION,
  MODERATION_ACTION_CODES,
  POST_REPORT_REASONS,
  USER_REPORT_REASONS,
} from "./constants.js";

describe("MODERATION_ACTION_CODES", () => {
  it("lists the nine stable codes — the schema check constraint's list", () => {
    expect(MODERATION_ACTION_CODES).toEqual([
      "post_removed",
      "post_restored",
      "user_suspended",
      "user_unsuspended",
      "user_banned",
      "user_unbanned",
      "role_changed",
      "case_resolved",
      "appeal_resolved",
    ]);
  });
});

describe("INVERSE_ACTION", () => {
  it("maps each appealable action to a real, distinct code", () => {
    const values = Object.values(INVERSE_ACTION);
    expect(values.every((code) => MODERATION_ACTION_CODES.includes(code))).toBe(true);
    expect(new Set(values).size).toBe(values.length);
  });

  it("covers exactly the four appealable actions — nothing more, nothing less", () => {
    expect(Object.keys(INVERSE_ACTION).sort()).toEqual([
      "post_removed",
      "role_changed",
      "user_banned",
      "user_suspended",
    ]);
  });

  it("role_changed maps to itself — the restore is another role change, logging the full swing", () => {
    expect(INVERSE_ACTION.role_changed).toBe("role_changed");
  });

  it("the non-appealable actions (restores, resolutions) have no inverse by construction", () => {
    for (const code of [
      "post_restored",
      "user_unsuspended",
      "user_unbanned",
      "case_resolved",
      "appeal_resolved",
    ]) {
      expect(Object.keys(INVERSE_ACTION)).not.toContain(code);
    }
  });
});

describe("APPEALABLE_ACTIONS", () => {
  it("is derived from INVERSE_ACTION — the two lists can never drift", () => {
    expect(APPEALABLE_ACTIONS).toEqual(Object.keys(INVERSE_ACTION));
  });
});

describe("report reason enums", () => {
  it("each set is distinct and non-empty — no duplicate codes, no empty picker", () => {
    expect(new Set(POST_REPORT_REASONS).size).toBe(POST_REPORT_REASONS.length);
    expect(new Set(USER_REPORT_REASONS).size).toBe(USER_REPORT_REASONS.length);
    expect(POST_REPORT_REASONS.length).toBeGreaterThan(0);
    expect(USER_REPORT_REASONS.length).toBeGreaterThan(0);
  });
});
