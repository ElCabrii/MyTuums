import { sql } from "drizzle-orm";
import { userGamingAccount } from "@my-tuums/db/schema";
import { expect } from "vitest";
import { z } from "zod";
import { base64Url } from "../native-auth.js";
import { createPostResultSchema } from "../rest/posts/contract.js";
import { api } from "./api.js";
import { fakeGaming } from "./gaming.js";
import { contextFor, createTestUser, type TestUser } from "./harness.js";
import { formRequest, jsonRequest, restRequest } from "./rest.js";
import { db } from "./runtime.js";

/** What the suites of the two cards a post can show, a Riot match and a Steam game, share. */

type Field = "matchCard" | "steamGameCard";
type Fields = Record<string, string | File>;

export async function seedLink(
  owner: TestUser,
  settings: Pick<typeof userGamingAccount.$inferInsert, "provider"> &
    Partial<typeof userGamingAccount.$inferInsert>,
) {
  const linkId = base64Url(crypto.getRandomValues(new Uint8Array(12)));
  await db.insert(userGamingAccount).values({
    linkId,
    userId: owner.id,
    displayName: "Gordon the player",
    consentedAt: new Date(),
    consentVersion: "test",
    ...settings,
  });
  return linkId;
}

/** Creates a post with a Gaming that must not be asked anything. */
export async function create(account: TestUser, fields: Fields) {
  const { service, calls } = fakeGaming();
  const response = await restRequest("/api/v1/posts", formRequest(fields), account, {
    gaming: service,
  });
  expect(calls).toEqual([]);
  return response;
}

export async function created(account: TestUser, fields: Fields) {
  const response = await create(account, fields);
  expect(response.status).toBe(200);
  return createPostResultSchema.parse(await response.json());
}

const errorSchema = z.object({
  error: z.object({ details: z.looseObject({ reason: z.string() }).optional() }),
});
export async function reason(response: Response) {
  const { error } = errorSchema.parse(await response.json());
  return { status: response.status, reason: error.details?.reason };
}

/** Resolves once exactly this many statements of the test database wait for a lock. */
export const lockWaiters = (waiting: number) =>
  expect
    .poll(
      async () =>
        (
          await db.execute(sql`select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`)
        ).rows.length,
      { interval: 10, timeout: 5_000 },
    )
    .toBe(waiting);

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
const jsonSchema: z.ZodType<Json> = z.json();

/** This field of every copy of the post in an answer, however deep. */
function cardsOf(field: Field, postId: string, value: Json): Json[] {
  if (Array.isArray(value)) return value.flatMap((item) => cardsOf(field, postId, item));
  const { data: fields } = z.record(z.string(), jsonSchema).safeParse(value);
  if (!fields) return [];
  const own = fields.id === postId && "attachments" in fields ? [fields[field]] : [];
  return [...own, ...Object.values(fields).flatMap((item) => cardsOf(field, postId, item))];
}

/** A post with a card that replies to one, is quoted by another, and is bookmarked. */
export async function cardScene(field: Field, tokenFor: (author: TestUser) => Promise<string>) {
  const [author, reader] = await Promise.all([createTestUser(), createTestUser()]);
  const card = { [`${field}Token`]: await tokenFor(author) };
  const parent = await created(reader, { content: "how did it go?" });
  const top = await created(author, { content: "zenith alone", ...card });
  const reply = await created(author, { content: "zenith reply", parentId: parent.id, ...card });
  const quote = await created(reader, { content: "look", quotedPostId: top.id });
  for (const { id } of [top, reply]) {
    await api.post.bookmark(contextFor(reader), { postId: id });
  }
  await api.post.repost(contextFor(reader), { postId: top.id });
  const surfaces: [string, string, RequestInit?][] = [
    [top.id, `/api/v1/posts/${top.id}`],
    [reply.id, `/api/v1/posts/${reply.id}`],
    [reply.id, `/api/v1/posts/${parent.id}/replies`],
    [top.id, `/api/v1/posts/${quote.id}`],
    [top.id, "/api/v1/feeds/global"],
    [top.id, "/api/v1/feeds/global/snapshots", jsonRequest("POST", {})],
    [top.id, `/api/v1/users/${author.id}/posts`],
    [reply.id, `/api/v1/users/${author.id}/posts?kind=replies`],
    [top.id, `/api/v1/users/${reader.id}/posts?kind=shares`],
    [top.id, "/api/v1/me/bookmarks"],
    [top.id, "/api/v1/search/posts?q=zenith"],
  ];
  /** What each surface shows a reader and the author, by path. */
  const shown = async () => {
    const found: { path: string; cards: Json[] }[] = [];
    for (const account of [reader, author]) {
      for (const [postId, path, init] of surfaces) {
        const response = await restRequest(path, init, account);
        expect([200, 404], path).toContain(response.status);
        const cards = cardsOf(field, postId, jsonSchema.parse(await response.json()));
        found.push({ path, cards });
      }
    }
    return found;
  };
  return { author, reader, top, reply, quote, shown };
}
