import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { user } from "@my-tuums/db/schema";
import { db } from "./testing/runtime.js";
import { promoteAccount, truncateAll } from "./testing/harness.js";

describe("moderation bootstrap", () => {
  beforeEach(truncateAll);
  afterAll(truncateAll);

  it("allows one concurrent admin appointment and refuses every later out-of-band role change", async () => {
    await db.insert(user).values(
      ["first", "second", "third"].map((username) => ({
        id: crypto.randomUUID(),
        username,
        name: username,
        email: `${username}@example.invalid`,
      })),
    );
    await expect(promoteAccount(db, "first", "owner")).rejects.toThrow(/Unknown role/);
    await expect(promoteAccount(db, "missing", "admin")).rejects.toThrow(/No user/);
    await expect(promoteAccount(db, "third", "moderator")).resolves.toContain("is now moderator");
    const attempts = await Promise.allSettled([
      promoteAccount(db, "first", "admin"),
      promoteAccount(db, "second", "admin"),
    ]);
    expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(await db.select().from(user).where(eq(user.role, "admin"))).toHaveLength(1);
    await expect(promoteAccount(db, "third", "staff")).rejects.toThrow(/Bootstrap is complete/);
    expect(
      await db.select({ role: user.role }).from(user).where(eq(user.username, "third")),
    ).toEqual([{ role: "moderator" }]);
  });
});
