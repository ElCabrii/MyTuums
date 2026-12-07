/**
 * Shared harness for the `*.int.test.ts` suites in this package.
 *
 * Not a test file itself — every integration suite imports from here rather
 * than hand-rolling a BetterAuth sign-up or a truncate statement, so there is
 * exactly one place that knows how to safely wipe the test database and mint
 * a real session.
 */
import { promoteUserPg } from "@my-tuums/db/promote";
import { badgeTierEffect } from "../badge-stamping.js";
import { moderateUser } from "../moderation-user.js";
import {
  beginGameCatalog,
  compatibilityRows,
  compatibilityRuns,
  compatibilityState,
  compatibilityVersions,
  noteCompatibilityRun,
} from "../game-catalog.js";
import { grantFounderBadgePg } from "@my-tuums/db/grant-founder-badge";
import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { beforeEach, vi } from "vitest";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { auth, db, testHelpers, webOrigin, appealToken } from "./runtime.js";
import {
  follow,
  mediaIntent,
  moderationAction,
  moderationEmail,
  notification,
  postLike,
  post,
  report,
  session,
  user,
} from "@my-tuums/db/schema";
import { LEGAL_VERSION } from "@my-tuums/auth/rules";
import type { EmailLocale } from "@my-tuums/auth";
import { makeAppealUrl, type PendingEmail } from "../moderation-actions.js";
import { moderationEmailContent, renderModerationEmail } from "../moderation-email-content.js";
import type { Context, EmailSender } from "../context.js";
import { createLinkFetchTransport } from "../link-card-node.js";
import { resolveLinkCard } from "../link-card.js";
import { purgeLinkCard } from "../moderation.js";
import { parseStoredMessageReportSnapshot } from "../message-report.js";
import type { MessageNotifier, MessagePushEvent } from "../message-events.js";
import { createRateLimiter, type RateLimiter } from "../rate-limit.js";
import type { UserRole } from "../roles.js";
import type { ObjectStorage, ObjectStorageMaintenance } from "../object-storage.js";

/**
 * `context.ts` types `Context.session` as `Awaited<ReturnType<typeof
 * auth.api.getSession>>`, which is nullable — a signed-out caller has no
 * session. Tests want the signed-in shape on its own, and deriving it this
 * way (rather than importing a `Session` type from `better-auth` directly)
 * matters: `better-auth` is a dependency of `@my-tuums/auth`, not of this
 * package, so a direct import would resolve at runtime — pnpm hoists it —
 * but not for `tsc`.
 */
export type AuthSession = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;

/**
 * A signed-up test user: their session, and a `Context` already carrying it.
 *
 * `sessionCookie` is the signed value of the `better-auth.session_token`
 * cookie, captured when the session was minted. It is NOT the same as
 * `session.session.token` — better-auth issues the cookie as
 * `<token>.<hmac-signature>` (URL-encoded), and `getSession` returns only the
 * token half, which cannot be re-signed client-side. Re-presenting the cookie
 * needs this stored value; see `sessionHeaders`.
 */
export interface TestUser {
  id: string;
  session: AuthSession;
  /** The signed `better-auth.session_token` cookie value from sign-up. */
  sessionCookie: string;
  context: Context;
}

/**
 * Every `*.int.test.ts` file's own rate-limit state, entirely separate from
 * production's (see `context.ts`'s `defaultRateLimiter`) and from every other
 * test file's — Vitest gives each test file a fresh module registry, so this
 * `let` starts over on every file that imports this module.
 *
 * `currentTestRateLimiter` is reassigned — not cleared — in the `beforeEach`
 * below, and `forwardingRateLimiter` is what lets `anonContext` stay a plain,
 * reusable exported object instead of a function every one of its ~50 call
 * sites would need to become: its methods read `currentTestRateLimiter` at
 * CALL time, not at import time, so the same `anonContext` reference
 * transparently gets a fresh budget every test without itself being
 * recreated. `contextFor` gets the same forwarding instance by default for
 * the same reason.
 *
 * Within a single test, every `contextFor(...)`/`anonContext` call still
 * shares one limiter — `beforeEach` only reassigns BETWEEN tests — so a test
 * that deliberately exhausts a budget across several calls (procedures.int.test.ts)
 * keeps working unchanged.
 */
let currentTestRateLimiter = createRateLimiter();

/**
 * Every message push an integration test's procedures emitted (issue #408):
 * the recording half of `testMessageNotifier`. Cleared with the limiter so a
 * test sees only its own events.
 */
export const recordedMessageEvents: { userId: string; event: MessagePushEvent }[] = [];

/** Recording push adapter shared by integration-test contexts. */
export const testMessageNotifier: MessageNotifier = {
  notify: (userId, event) => {
    recordedMessageEvents.push({ userId, event });
    return Promise.resolve();
  },
};

beforeEach(() => {
  currentTestRateLimiter = createRateLimiter();
  recordedMessageEvents.length = 0;
});

const forwardingRateLimiter: RateLimiter = {
  consume: (key, policy) => currentTestRateLimiter.consume(key, policy),
};

/**
 * The real link-card transport, shared by every harness-built context: only
 * `link-card.int.test.ts` overrides it (with a fake network), and that suite
 * builds its contexts by hand for exactly that reason.
 */
const defaultTestLinkTransport = createLinkFetchTransport();

/** Recording email adapter shared by integration-test contexts. */
export const testEmailSender: EmailSender = {
  send: vi.fn(() => Promise.resolve()),
};

/** Render the committed notice without acknowledging or delivering it. */
export async function buildPendingEmail(
  pending: PendingEmail,
  locale: EmailLocale,
  origin: string,
) {
  const [notice] = await db
    .select()
    .from(moderationEmail)
    .where(
      and(
        eq(moderationEmail.sourceId, pending.sourceId),
        eq(moderationEmail.userId, pending.userId),
      ),
    );
  if (!notice) throw new Error("Expected a committed moderation notice.");
  return renderModerationEmail(moderationEmailContent.parse(notice.content), {
    locale,
    webOrigin: origin,
    appealUrl: () =>
      makeAppealUrl({ webOrigin: origin, appealToken }, pending.sourceId, pending.userId),
  });
}

/**
 * An in-memory stand-in for a Storage Bucket.
 *
 * Integration tests run against real Postgres and the real Better Auth
 * instance, deliberately — but a bucket is where that principle stops paying.
 * It is a network service outside the transaction the truncate helper controls,
 * so objects written by a test would survive it, accumulate, and cost money;
 * and asserting "the row points at the object we stored" needs no S3 at all.
 * `Context.storage` exists as an injectable field precisely so this can be
 * substituted (see the doc comment there).
 *
 * `objects` is exported so a test can assert what was written and deleted.
 * `resetTestStorage()` clears it, and the `beforeEach` above's sibling below
 * calls it, so no file has to remember.
 */
export const testStorageObjects = new Map<string, { contentType: string; bytes: Uint8Array }>();

export const testStorage: ObjectStorageMaintenance = {
  put(key, bytes, contentType) {
    testStorageObjects.set(key, { contentType, bytes });
    return Promise.resolve();
  },
  remove(key) {
    testStorageObjects.delete(key);
    return Promise.resolve();
  },
  head(key) {
    const object = testStorageObjects.get(key);
    return Promise.resolve(object ? { contentType: object.contentType } : null);
  },
  get(key) {
    const object = testStorageObjects.get(key);
    return Promise.resolve(
      object ? { bytes: object.bytes, contentType: object.contentType } : null,
    );
  },
  listByPrefix(prefix) {
    return Promise.resolve([...testStorageObjects.keys()].filter((key) => key.startsWith(prefix)));
  },
  removeMany(keys) {
    for (const key of keys) testStorageObjects.delete(key);
    return Promise.resolve(keys.length);
  },
  removeByPrefix(prefix) {
    let removed = 0;
    for (const key of testStorageObjects.keys()) {
      if (key.startsWith(prefix)) {
        testStorageObjects.delete(key);
        removed += 1;
      }
    }
    return Promise.resolve(removed);
  },
};

beforeEach(() => {
  testStorageObjects.clear();
  vi.mocked(testEmailSender.send).mockReset().mockResolvedValue();
});

/**
 * Mints a usable, onboarding-complete fixture account and a real session for
 * it, through `@my-tuums/auth/testing`'s privileged helpers.
 *
 * The session is created by `authTest`, then resolved through the PRODUCTION
 * `auth.api.getSession` — the two instances share `BETTER_AUTH_SECRET` and
 * the `session` table, so what lands in `context.session` is byte-for-byte
 * what `createContext` builds from a real request. `auth.int.test.ts` pins
 * that property directly ("mints a session that the production auth instance
 * accepts").
 *
 * It deliberately does NOT go through `signUpEmail` + `signInEmail`. Those
 * two calls cost one scrypt hash each — about 430ms per fixture, and this
 * package creates several hundred of them, which was most of the integration
 * suite's runtime. Nothing outside `auth.int.test.ts` is asserting anything
 * about sign-up: that file exercises the production instance's rules
 * (verification, handle bounds, date of birth, legal consent, password
 * policy) on purpose and must keep doing so, and the browser suite registers
 * real accounts through the real form. Here the account is a premise, not the
 * thing under test.
 *
 * Two consequences worth knowing:
 *
 * - There is no `account` row, because there is no password. A test that
 *   needs to sign in with credentials belongs in `auth.int.test.ts` with the
 *   production instance.
 * - `authTest` carries no `databaseHooks`, so the fixture bypasses the
 *   user-field rules. The handle is still canonicalised — migration
 *   `0015_lowercase_usernames` installs a database trigger that lowercases
 *   `username` and derives `display_username` on every write, whoever the
 *   writer is.
 */
export async function createTestUser(overrides?: {
  username?: string;
  name?: string;
  /** Fixed id for comparison fixtures (see testing/det.ts); random when omitted. */
  id?: string;
}): Promise<TestUser> {
  const uuid = randomUUID();
  const test = await testHelpers();

  const created = test.createUser({
    email: `vitest+${overrides?.id ?? uuid}@example.com`,
    name: overrides?.name ?? "Vitest User",
    emailVerified: true,
    username: overrides?.username ?? `vitest${uuid.replace(/-/g, "").slice(0, 8)}`,
    // The admin plugin supplies this default on the production instance;
    // `authTest` does not carry that plugin, and a null role is a shape no
    // real account has.
    role: "user",
    // Fixtures are meant to be usable, so they are onboarding-complete:
    // `protectedProcedure` refuses a session with no handle, no date of birth
    // or no current legal consent (hasCompletedOnboarding /
    // hasCurrentLegalConsent in packages/auth/src/rules.ts), and almost every
    // test in this package calls a protected procedure. A test that wants an
    // incomplete account clears the column on the row and re-fetches the
    // session itself (see onboarding-gate.int.test.ts).
    dateOfBirth: new Date("1995-01-01"),
    legalAcceptedAt: new Date(),
    legalVersion: LEGAL_VERSION,
  });
  if (overrides?.id !== undefined) created.id = overrides.id;
  await test.saveUser(created);

  const { cookies } = await test.login({ userId: created.id });
  const sessionCookie = cookies.find(
    (cookie) => cookie.name === "better-auth.session_token",
  )?.value;
  if (!sessionCookie) {
    throw new Error(
      "authTest.login() returned no better-auth.session_token cookie — " +
        "the session cookie name has changed upstream.",
    );
  }

  const session = await auth.api.getSession({
    headers: new Headers({ cookie: `better-auth.session_token=${sessionCookie}` }),
  });
  if (!session) {
    throw new Error(
      "auth.api.getSession() returned null for a session minted by authTest — " +
        "the two instances no longer share a secret or a session table.",
    );
  }

  return {
    id: session.user.id,
    session,
    sessionCookie,
    // Only ever read as `.context.db` for raw drizzle assertions in these
    // tests (not for making rate-limited calls — those go through
    // `contextFor`), so the forwarding limiter is a formality here, not a
    // behaviour anything actually exercises.
    context: {
      db,
      webOrigin,
      appealToken,
      session,
      requestId: "test-request-id",
      rateLimiter: forwardingRateLimiter,
      storage: testStorage,
      videoUploads: null,
      videoJobs: null,
      linkTransport: defaultTestLinkTransport,
      emailSender: testEmailSender,
      messageNotifier: testMessageNotifier,
    },
  };
}

/**
 * The expensive fixture: an account with a real credential, created and
 * signed in through the PRODUCTION instance.
 *
 * `createTestUser` above deliberately mints no password, which makes
 * `auth.api.signInEmail` throw for every fixture — vacuously satisfying any
 * "sign-in is refused" assertion. Better Auth's admin plugin enforces a ban
 * at sign-in, not at session resolution (a suspended account's *new* session
 * still resolves), so proving a suspension actually locks an account needs a
 * credential to be refused. That is the only reason to reach for this: two
 * scrypt hashes, about 430ms, versus about 95ms for the ordinary fixture.
 *
 * Returns the account's email and password alongside the usual `TestUser`, so
 * the caller can attempt the sign-in it is asserting about.
 */
export async function createPasswordTestUser(): Promise<
  TestUser & { email: string; password: string }
> {
  const uuid = randomUUID();
  const email = `vitest-pw+${uuid}@example.com`;
  // Same fixture passphrase as the sign-up suite — env-overridable, and never
  // a credential of any real environment.
  const password = process.env.VITEST_SIGN_IN_PASSPHRASE ?? "vitest-Sup3rSecret!";

  await auth.api.signUpEmail({
    body: {
      email,
      password,
      name: "Vitest User",
      username: `vitestpw${uuid.replace(/-/g, "").slice(0, 8)}`,
      dateOfBirth: new Date("1995-01-01"),
      legalAcceptedAt: new Date(),
      legalVersion: LEGAL_VERSION,
    },
  });

  const [created] = await db.select({ id: user.id }).from(user).where(eq(user.email, email));
  if (!created) throw new Error("createPasswordTestUser: signUpEmail created no user row.");
  // requireEmailVerification means sign-up issues no session; fixtures are
  // grandfathered the same way migration 0014 grandfathered real accounts.
  await db.update(user).set({ emailVerified: true }).where(eq(user.id, created.id));

  const signIn = await auth.api.signInEmail({ body: { email, password }, returnHeaders: true });
  const setCookie = signIn.headers.get("set-cookie");
  if (!setCookie) throw new Error("createPasswordTestUser: sign-in returned no set-cookie.");

  // better-auth issues the cookie as `<token>.<hmac>`; the signature cannot be
  // rebuilt from `session.session.token`, so the signed value is parsed out
  // once here and re-presented by `sessionHeaders`.
  const sessionCookie = setCookie
    .split(/,(?=\s*[\w.]+=)/)
    .map((part) => part.trim().split(";")[0])
    .find((pair) => pair.startsWith("better-auth.session_token="))
    ?.slice("better-auth.session_token=".length);
  if (!sessionCookie) throw new Error("createPasswordTestUser: no session_token cookie.");

  const session = await auth.api.getSession({ headers: new Headers({ cookie: setCookie }) });
  if (!session) throw new Error("createPasswordTestUser: the sign-in cookie did not round-trip.");

  return {
    id: session.user.id,
    session,
    sessionCookie,
    email,
    password,
    context: {
      db,
      webOrigin,
      appealToken,
      session,
      requestId: "test-request-id",
      rateLimiter: forwardingRateLimiter,
      storage: testStorage,
      videoUploads: null,
      videoJobs: null,
      linkTransport: defaultTestLinkTransport,
      emailSender: testEmailSender,
      messageNotifier: testMessageNotifier,
    },
  };
}

/** The context a signed-out caller gets — what `createContext` builds when there's no session. */
export const anonContext: Context = {
  db,
  webOrigin,
  appealToken,
  session: null,
  requestId: "test-request-id",
  rateLimiter: forwardingRateLimiter,
  storage: testStorage,
  videoUploads: null,
  videoJobs: null,
  linkTransport: defaultTestLinkTransport,
  emailSender: testEmailSender,
  messageNotifier: testMessageNotifier,
};

/**
 * A signed-in caller's context, optionally carrying a specific `RateLimiter`
 * instance — a test that wants a budget isolated even from its own file's
 * other tests (rather than the per-test-file default above) can pass its own
 * `createRateLimiter()`.
 */
export function contextFor(
  user: TestUser,
  rateLimiter: RateLimiter = forwardingRateLimiter,
  storage: ObjectStorage | null = testStorage,
  emailSender: EmailSender = testEmailSender,
): Context {
  return {
    db,
    webOrigin,
    appealToken,
    session: user.session,
    requestId: "test-request-id",
    rateLimiter,
    storage,
    videoUploads: null,
    videoJobs: null,
    linkTransport: defaultTestLinkTransport,
    emailSender,
    messageNotifier: testMessageNotifier,
  };
}

/** Clear the file's test database, including records that intentionally outlive users. */
export async function truncateAll(): Promise<void> {
  await db.execute(sql`do $$ begin
    execute (select 'truncate ' || string_agg(format('%I.%I', schemaname, tablename), ', ')
      || ' restart identity cascade' from pg_tables where schemaname = 'public');
  end $$`);
}

/**
 * Direct drizzle inserts for pagination fixtures — much faster than going
 * through `post.create` for 40+ rows, and it lets a test control `createdAt`
 * precisely, which the API has no way to do at all. That precision is what
 * makes the millisecond-tie tests possible: they need several rows to share
 * an *identical* timestamp, not just a close one.
 *
 * `createdAt` is omitted from a row's insert (rather than passed as
 * `undefined`) when not given, so the column's own `defaultNow()` applies —
 * passing `undefined` explicitly risks drizzle treating the key as present.
 */
export async function seedPosts(
  authorId: string,
  count: number,
  opts: {
    parentId?: string;
    /** A single instant for every row, or a per-row factory. Omit to let the column default apply. */
    createdAt?: Date | ((index: number) => Date);
  } = {},
): Promise<{ id: string; createdAt: Date }[]> {
  if (count <= 0) return [];

  const rows: (typeof post.$inferInsert)[] = Array.from({ length: count }, (_, i) => {
    const row: typeof post.$inferInsert = {
      id: randomUUID(),
      authorId,
      content: `seed post ${i} ${randomUUID()}`,
    };
    if (opts.parentId) row.parentId = opts.parentId;
    if (opts.createdAt) {
      row.createdAt = opts.createdAt instanceof Date ? opts.createdAt : opts.createdAt(i);
    }
    return row;
  });

  const seeded = await db
    .insert(post)
    .values(rows)
    .returning({ id: post.id, createdAt: post.createdAt });

  // The contract every caller destructures against ("give me N posts, get N
  // rows"), refused here rather than guarded at each call site — the e2e
  // specs guard per site because their helper is a different implementation;
  // here one refusal keeps a harness regression from surfacing three lines
  // later as `Cannot read properties of undefined`.
  if (seeded.length !== count) {
    throw new Error(`seedPosts returned ${seeded.length} rows for count ${count}`);
  }
  return seeded;
}

/**
 * The cookie header that re-presents a session to better-auth — the same
 * `better-auth.session_token` cookie a real browser would send.
 *
 * This MUST use the user's stored `sessionCookie` (the signed value captured
 * when the session was minted), not `session.session.token`: better-auth
 * issues the cookie as `<token>.<hmac-signature>`, and the signature cannot be
 * rebuilt from the token alone. A `TestUser` carries the signed value
 * precisely so a test can re-fetch a session (a role change, a fresh
 * post-suspension read) through the real `getSession` path.
 */
export function sessionHeaders(user: TestUser): Headers {
  return new Headers({ cookie: `better-auth.session_token=${user.sessionCookie}` });
}

/**
 * Re-fetches a user's session through the real `auth.api.getSession`.
 *
 * The app deliberately runs no session cookie cache (packages/auth), so a
 * role or ban change lands on the NEXT `getSession` — this helper is the way
 * a test moves to that next one after mutating the `user` row directly.
 * Throws when the session no longer exists (a suspension deleted it), which
 * is exactly the assertion the suspension tests need to make by hand anyway.
 */
export async function freshSessionFor(testUser: TestUser): Promise<TestUser> {
  const session = await auth.api.getSession({ headers: sessionHeaders(testUser) });
  if (!session) {
    throw new Error("freshSessionFor: getSession returned null — the session no longer exists.");
  }
  return {
    id: testUser.id,
    session,
    // The signed cookie survives unchanged — `getSession` does not rotate the
    // token or its signature, so the same value keeps re-presenting the same
    // session until a suspension deletes the row.
    sessionCookie: testUser.sessionCookie,
    context: {
      db,
      webOrigin,
      appealToken,
      session,
      requestId: "test-request-id",
      rateLimiter: forwardingRateLimiter,
      storage: testStorage,
      videoUploads: null,
      videoJobs: null,
      linkTransport: defaultTestLinkTransport,
      emailSender: testEmailSender,
      messageNotifier: testMessageNotifier,
    },
  };
}

/**
 * Sets a user's role directly in the database.
 *
 * The admin plugin's own `/api/auth/admin/*` endpoints are 404'd
 * (apps/server/src/worker-request-handler.ts) — our role gates are the only surface,
 * and to exercise a moderator gate a test needs a moderator. Promoting
 * through the row is the same path `pnpm db:promote` uses; the new role lands
 * on the next `getSession` (see `freshSessionFor`).
 */
export async function setUserRole(userId: string, role: UserRole): Promise<void> {
  await db.update(user).set({ role }).where(eq(user.id, userId));
}

/**
 * Bans a user directly in the database — `expiresAt` null is a permanent ban,
 * a past date an expired suspension, a future date a live one. The visibility
 * predicate reads the row at query time, so the effect is immediate for any
 * caller; only the `user` row itself changes.
 */
export async function setUserBan(
  userId: string,
  args: { reason: string; expiresAt: Date | null },
): Promise<void> {
  await db
    .update(user)
    .set({ banned: true, banReason: args.reason, banExpires: args.expiresAt })
    .where(eq(user.id, userId));
}

/**
 * Make one kind of write fail, to prove its transaction rolls back. `on` is the
 * trigger's event, such as "update of favorite_count on game". Returns the undo.
 */
export async function failWrites(on: string): Promise<() => Promise<void>> {
  const table = on.split(" ").at(-1) ?? "user";
  const event = on.split(" ")[0] ?? "update";
  await db.execute(
    sql.raw(`create or replace function injected_failure() returns trigger language plpgsql as
      $$ begin raise exception 'injected failure'; end $$`),
  );
  await db.execute(
    sql.raw(`create trigger injected_failure before ${event} on "${table}"
      for each row execute function injected_failure()`),
  );
  return async () => {
    await db.execute(sql.raw(`drop trigger injected_failure on "${table}"`));
  };
}

/**
 * The video playback columns for a directly seeded row. D1 stores one `playback`
 * JSON document; Postgres spreads it over four columns (the design), so a seed
 * that predates the row goes through this one helper to stay the same file.
 */
export function videoPlaybackColumns(
  playback: {
    width?: number;
    height?: number;
    duration?: number;
    captionLanguage?: string | null;
  } | null,
) {
  return {
    playbackWidth: playback?.width ?? null,
    playbackHeight: playback?.height ?? null,
    playbackDurationSeconds: playback?.duration ?? null,
    playbackCaptionLanguage: playback?.captionLanguage ?? null,
  };
}

/** Resolve a link card as a procedure would: Postgres takes the explicit deps. */
export function resolveCard(context: Context, url: string) {
  return resolveLinkCard(
    { db: context.db, storage: context.storage, linkTransport: context.linkTransport },
    url,
  );
}

/** Purge a link card; the procedure's role gate is the caller's concern, as on D1. */
export function purgeCard(
  context: Context,
  args: { url: string; actorId: string; reason: string },
) {
  return purgeLinkCard(context.db, context.storage, args);
}

/**
 * Run one raw statement with `?` placeholders against the driver, returning
 * rows. D1's client binds them directly; Postgres rewrites them to `$n`.
 */
export async function runClientSql<T = unknown>(
  database: Context["db"],
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  let index = 0;
  const converted = text.replace(/\?/g, () => `$${(index += 1)}`);
  type PgClientDatabase = Context["db"] & {
    $client: { query<T>(text: string, params: unknown[]): Promise<{ rows: T[] }> };
  };
  // SAFETY: drizzle's node-postgres handle keeps the driver client on `$client`;
  // the schema-derived type omits it.
  const client = (database as PgClientDatabase).$client;
  const result = await client.query<T>(converted, params);
  return result.rows;
}

/**
 * Run `hook` once, immediately before the next atomic write (Postgres's
 * transaction). Returns the restore function.
 */
export function interceptNextWrite(database: Context["db"], hook: () => Promise<void>): () => void {
  const original = database.transaction.bind(database);
  const spy = vi
    .spyOn(database, "transaction")
    .mockImplementationOnce(async (callback: Parameters<typeof original>[0]) => {
      await hook();
      return original(callback);
    });
  return () => spy.mockRestore();
}

/** The message report evidence this store keeps, parsed to the shared shape. */
export async function messageReportSnapshot(database: Context["db"], targetId: string) {
  const [row] = await database
    .select({ snapshotJson: report.snapshotJson })
    .from(report)
    .where(and(eq(report.targetType, "message"), eq(report.targetId, targetId)))
    .limit(1);
  // SAFETY: jsonb columns come back already parsed; the parser accepts the
  // stored document shape and returns null for anything else.
  const stored = (row?.snapshotJson ?? null) as Parameters<
    typeof parseStoredMessageReportSnapshot
  >[0];
  return parseStoredMessageReportSnapshot(stored);
}

/** The user a `case_resolved` audit row names as its target. */
export async function readAuditTargetUser(
  database: Context["db"],
  actionId: string,
): Promise<string | null> {
  const [row] = await database
    .select({ targetType: moderationAction.targetType, targetId: moderationAction.targetId })
    .from(moderationAction)
    .where(eq(moderationAction.id, actionId))
    .limit(1);
  return row?.targetType === "user" ? (row.targetId ?? null) : null;
}

/** Grant the Founder badge out of band (Postgres's advisory-lock transaction). */
export function grantFounder(database: Context["db"], username: string) {
  return grantFounderBadgePg(database, username);
}

/** Bulk bare users; one multi-row insert per 500 rows (well under the parameter cap). */
export async function insertBareUsers(
  database: Context["db"],
  rows: { id: string; name: string; email: string }[],
): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += 500) {
    await database.insert(user).values(rows.slice(offset, offset + 500));
  }
}

/** Bulk follow edges. */
export async function insertFollowEdges(
  database: Context["db"],
  followerIds: readonly string[],
  followingId: string,
): Promise<void> {
  for (let offset = 0; offset < followerIds.length; offset += 500) {
    await database
      .insert(follow)
      .values(
        followerIds.slice(offset, offset + 500).map((followerId) => ({ followerId, followingId })),
      );
  }
}

/** Bulk likes. */
export async function insertLikes(
  database: Context["db"],
  postId: string,
  likerIds: readonly string[],
): Promise<void> {
  for (let offset = 0; offset < likerIds.length; offset += 500) {
    await database
      .insert(postLike)
      .values(likerIds.slice(offset, offset + 500).map((userId) => ({ postId, userId })))
      .onConflictDoNothing();
  }
}

/** Postgres has no D1 batch: the seed statements run one after another. */
export async function seedBatch(statements: PromiseLike<unknown>[]): Promise<void> {
  for (const statement of statements) await statement;
}

/** Let the clock reach the next millisecond before a second timestamped write. */
export function nextMillisecond(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 2));
}

/** Promote one account by handle, refusing a second bootstrap admin. */
export function promoteAccount(database: Context["db"], username: string, role: string) {
  return promoteUserPg(database, username, role);
}

/** Run one hand-written SELECT and return its rows. */
export async function selectRows<T extends Record<string, string | number | boolean | null>>(
  database: Context["db"],
  statement: SQL,
): Promise<T[]> {
  const result = await database.execute(statement);
  // SAFETY: the caller names the row shape of its own hand-written SELECT.
  return result.rows as T[];
}

/** The pending post uploads this store keeps for one post. */
export async function postMediaUploads(
  database: Context["db"],
  postId: string,
): Promise<{ postId: string; expiresAt: Date }[]> {
  const rows = await database
    .select({ scope: mediaIntent.scope, readyAt: mediaIntent.readyAt })
    .from(mediaIntent)
    .where(and(eq(mediaIntent.kind, "upload"), eq(mediaIntent.scope, `post:${postId}`)));
  return rows.map((row) => ({ postId, expiresAt: row.readyAt }));
}

/** Move a post upload's expiry, so publication/cleanup can be exercised. */
export async function expirePostMediaUpload(
  database: Context["db"],
  postId: string,
  at: Date,
): Promise<void> {
  await database
    .update(mediaIntent)
    .set({ readyAt: at })
    .where(and(eq(mediaIntent.kind, "upload"), eq(mediaIntent.scope, `post:${postId}`)));
}

/** The stream-cleanup debt row this store records for one video. */
export function cleanupDebt(videoId: string, streamUid: string) {
  return { videoId, streamUid };
}

/** Stamp a tiered badge family from an explicit count (Postgres's one effect). */
export async function stampBadgeTier(
  database: Context["db"],
  args: {
    userId: string;
    tiers: Parameters<typeof badgeTierEffect>[0]["tiers"];
    count: Parameters<typeof badgeTierEffect>[0]["count"];
  },
): Promise<void> {
  await database.execute(sql`with ${badgeTierEffect(args)} select 1`);
}

/** Insert one moderation action against a post or user target. */
export async function insertModerationAction(
  database: Context["db"],
  row: {
    action: string;
    targetType: "post" | "user" | "message";
    targetId: string;
    reason?: string | null;
    createdAt?: Date;
  },
): Promise<string> {
  const [inserted] = await database
    .insert(moderationAction)
    .values({
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId,
      reason: row.reason ?? null,
      createdAt: row.createdAt,
    })
    .returning({ id: moderationAction.id });
  return inserted.id;
}

/** Bulk notification rows. */
export async function insertNotifications(
  database: Context["db"],
  rows: Array<{
    id: string;
    recipientId: string;
    actorId: string | null;
    type: (typeof notification.$inferSelect)["type"];
    createdAt: Date;
  }>,
): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += 500) {
    await database.insert(notification).values(rows.slice(offset, offset + 500));
  }
}

/** Insert two notifications that collide on the primary key, atomically. */
export async function insertDuplicateNotifications(
  database: Context["db"],
  row: {
    id: string;
    recipientId: string;
    actorId: string;
    type: (typeof notification.$inferSelect)["type"];
  },
): Promise<void> {
  await database.transaction(async (tx) => {
    await tx.insert(notification).values(row);
    await tx.insert(notification).values(row);
  });
}

/** Filters a moderation action by its post target, whichever column D1 uses. */
export function postTarget(postId: string) {
  return eq(moderationAction.targetId, postId);
}

/** Filters a moderation action by its user target. */
export function userTarget(userId: string) {
  return eq(moderationAction.targetId, userId);
}

/** The post a stored moderation action names, or null. */
export function actionPostTarget(row: typeof moderationAction.$inferSelect): string | null {
  return row.targetType === "post" ? row.targetId : null;
}

/** Seed one session for an account, whatever this store's ban trigger says. */
export async function insertSession(
  database: Context["db"],
  row: {
    id: string;
    token: string;
    userId: string;
    expiresAt: Date;
    updatedAt: Date;
  },
): Promise<void> {
  // The ban trigger refuses a new session for a suspended account. A fixture
  // testing what a suspension does to a *pre-existing* session must insert it.
  await database.execute(sql`alter table session disable trigger session_refuse_banned`);
  try {
    await database.insert(session).values(row);
  } finally {
    await database.execute(sql`alter table session enable trigger session_refuse_banned`);
  }
}

/** Build a user-moderation plan now, to run later. */
export function planUserModeration(
  database: Context["db"],
  args: Parameters<typeof moderateUser>[1],
) {
  return args;
}

/** Run a user-moderation plan; a refusal leaves the account untouched. */
export async function runUserModerationPlan(
  database: Context["db"],
  plan: ReturnType<typeof planUserModeration>,
): Promise<unknown[]> {
  try {
    await moderateUser(database, plan);
    return [[], []];
  } catch (error) {
    if (error instanceof ORPCError && error.code === "FORBIDDEN") return [[], []];
    throw error;
  }
}

/** Start a catalog run, keeping the D1 call shape on both stores. */
export async function beginCatalog(
  database: Context["db"],
  syncedAt: Date,
  skipIfCurrent = false,
): Promise<string> {
  const id = await beginGameCatalog(database, syncedAt, skipIfCurrent);
  noteCompatibilityRun(id, syncedAt);
  return id;
}

/** Every staged catalog version, newest shape shared by both stores. */
export function catalogVersions(database: Context["db"]) {
  void database;
  return Promise.resolve(compatibilityVersions());
}

/** One staged catalog version by id. */
export function catalogVersion(database: Context["db"], id: string) {
  void database;
  return Promise.resolve(compatibilityVersions().filter((row) => row.id === id));
}

/** Every staged catalog row of one version. */
export function catalogRows(database: Context["db"], id: string) {
  void database;
  return Promise.resolve(compatibilityRows(id));
}

/** The catalog state row(s). */
export function catalogState(database: Context["db"]) {
  return compatibilityState(database);
}

/** Let the running catalog lease lapse. */
export async function expireCatalogLease(database: Context["db"]): Promise<void> {
  await database.execute(
    sql`update game_catalog_lease set lease_until = clock_timestamp() - interval '1 second' where id = 1`,
  );
}

/** Forget in-memory catalog compatibility runs between tests. */
export function resetCatalogCompat(): void {
  compatibilityRuns.clear();
}

/** Make the catalog publisher's final pointer write fail. */
export function failCatalogPublish(): Promise<() => Promise<void>> {
  return failWrites("update on game_catalog_lease");
}
