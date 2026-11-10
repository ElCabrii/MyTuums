import { getTableConfig, SQLiteSyncDialect, type SQLiteTable } from "drizzle-orm/sqlite-core";
import { PROMOTABLE_ROLES } from "@my-tuums/db/promote";
import { moderationAction, notification, report } from "@my-tuums/db/schema";
import { describe, expect, it } from "vitest";
import { MODERATION_ACTION_CODES, POST_REPORT_REASONS, USER_REPORT_REASONS } from "./constants.js";
import { NOTIFICATION_TYPES } from "./notifications.js";
import { USER_ROLES } from "./roles.js";

/**
 * Lists such as the notification types are repeated as SQL CHECK constraints
 * in the schema, because the database package cannot import API constants.
 * Nothing ties the two copies together except this file: a code added to one
 * side only would either be refused by the database at runtime or pass a
 * validator that no row can satisfy.
 *
 * Only lists with a TypeScript counterpart are pinned here. The video state,
 * appeal status, badge, job kind, media intent kind and report target type
 * lists have no runtime constant to compare against.
 */

/** The quoted literals of the `in (...)` list in the named CHECK constraint. */
function checkLiterals(table: SQLiteTable, name: string): string[] {
  const found = getTableConfig(table).checks.find((c) => c.name === name);
  if (!found) throw new Error(`no CHECK constraint named ${name}`);
  const { sql } = new SQLiteSyncDialect().sqlToQuery(found.value);
  const list = /\bin\s*\(([^)]*)\)/i.exec(sql)?.[1];
  if (list === undefined) throw new Error(`CHECK ${name} has no in (...) list: ${sql}`);
  return [...list.matchAll(/'([^']*)'/g)].map((match) => match[1] ?? "");
}

describe("SQL CHECK lists match their TypeScript constants", () => {
  it("notification.type", () => {
    expect(checkLiterals(notification, "notification_type").toSorted()).toEqual(
      [...NOTIFICATION_TYPES].toSorted(),
    );
  });

  it("moderation_action.action", () => {
    expect(checkLiterals(moderationAction, "moderation_action_action")).toEqual([
      ...MODERATION_ACTION_CODES,
    ]);
  });

  it("report.reason is the union of the per-kind report reasons", () => {
    const union = [...new Set([...POST_REPORT_REASONS, ...USER_REPORT_REASONS])];
    expect(checkLiterals(report, "report_reason").toSorted()).toEqual(union.toSorted());
  });
});

describe("PROMOTABLE_ROLES", () => {
  it("is every API role except the default one", () => {
    expect([...PROMOTABLE_ROLES].toSorted()).toEqual(
      USER_ROLES.filter((role) => role !== "user").toSorted(),
    );
  });
});
