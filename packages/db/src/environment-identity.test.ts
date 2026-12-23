import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pg from "pg";
import {
  checkEnvironmentIdentity,
  createEnvironmentCheck,
  DatabaseRoleOwnsSchemaError,
  ENVIRONMENT_MARKER_OBJECT,
  environmentFromOrigin,
  readBucketEnvironment,
  readDatabaseEnvironment,
  writeDatabaseEnvironment,
  type EnvironmentMarkerBucket,
} from "./environment-identity.js";
import {
  createPgAppRole,
  createPgTestDatabase,
  pgTestAdminUrl,
  pgTestUrl,
  type PgAppRole,
  type PgTestDatabase,
} from "./testing/index.js";

let database: PgTestDatabase;
let app: PgAppRole;

before(async () => {
  database = await createPgTestDatabase();
  app = await createPgAppRole(database);
  const client = await database.connect();
  try {
    await writeDatabaseEnvironment(client, "preview");
  } finally {
    client.release();
  }
});
after(async () => {
  await database.drop();
  await app.drop();
});

function bucketWith(environment: string | null): EnvironmentMarkerBucket {
  return {
    get(key) {
      assert.equal(key, ENVIRONMENT_MARKER_OBJECT);
      if (environment === null) return Promise.resolve(null);
      return Promise.resolve({
        // SAFETY: the test chooses the caller's generic; the marker shape is
        // this file's own document.
        json: <T>() => Promise.resolve({ environment } as T),
      });
    },
  };
}

const readDatabase = () => readDatabaseEnvironment(app.url);
const readOwnerDatabase = () => readDatabaseEnvironment(pgTestUrl(database.name));

void test("the environment is derived from the origin the configuration already checks", () => {
  assert.equal(environmentFromOrigin("https://mytuums.com"), "production");
  assert.equal(environmentFromOrigin("https://preview.mytuums.com"), "preview");
  assert.equal(environmentFromOrigin("http://localhost:5173"), "development");
  assert.throws(() => environmentFromOrigin("https://staging.example.test"));
});

void test("matching database and bucket markers pass", async () => {
  assert.equal(await readDatabase(), "preview");
  assert.equal(await readBucketEnvironment(bucketWith("preview")), "preview");
  assert.deepEqual(
    await checkEnvironmentIdentity({
      environment: "preview",
      database: readDatabase,
      bucket: () => readBucketEnvironment(bucketWith("preview")),
    }),
    { ok: true },
  );
});

void test("a database marker from another environment refuses", async () => {
  assert.deepEqual(
    await checkEnvironmentIdentity({
      environment: "production",
      database: readDatabase,
      bucket: () => readBucketEnvironment(bucketWith("production")),
    }),
    { ok: false, source: "database" },
  );
});

void test("a bucket marker from another environment refuses", async () => {
  assert.deepEqual(
    await checkEnvironmentIdentity({
      environment: "preview",
      database: readDatabase,
      bucket: () => readBucketEnvironment(bucketWith("production")),
    }),
    { ok: false, source: "bucket" },
  );
});

void test("a missing database marker refuses", async () => {
  const client = await database.connect();
  try {
    await client.query("delete from environment_identity");
  } finally {
    client.release();
  }
  assert.deepEqual(
    await checkEnvironmentIdentity({
      environment: "preview",
      database: readDatabase,
      bucket: () => readBucketEnvironment(bucketWith("preview")),
    }),
    { ok: false, source: "database" },
  );
  const restore = await database.connect();
  try {
    await writeDatabaseEnvironment(restore, "preview");
  } finally {
    restore.release();
  }
});

void test("the table owner cannot run as the app", async () => {
  assert.deepEqual(
    await checkEnvironmentIdentity({
      environment: "preview",
      database: readOwnerDatabase,
      bucket: () => readBucketEnvironment(bucketWith("preview")),
    }),
    { ok: false, source: "database", reason: "database_role_owns_schema" },
  );
});

void test("the owner refusal is kept for the isolate", async () => {
  let reads = 0;
  const check = createEnvironmentCheck(() => {
    reads += 1;
    return checkEnvironmentIdentity({
      environment: "preview",
      database: readOwnerDatabase,
      bucket: () => readBucketEnvironment(bucketWith("preview")),
    });
  });
  const first = await check();
  assert.equal(first.ok, false);
  assert.equal(first.ok === false ? first.reason : undefined, "database_role_owns_schema");
  assert.equal((await check()).ok, false);
  assert.equal(reads, 1, "a definite role refusal is kept for the isolate");
});

void test("a missing or unreadable bucket marker refuses", async () => {
  assert.equal(await readBucketEnvironment(bucketWith(null)), null);
  assert.deepEqual(
    await checkEnvironmentIdentity({
      environment: "preview",
      database: readDatabase,
      bucket: () => readBucketEnvironment(bucketWith(null)),
    }),
    { ok: false, source: "bucket" },
  );
  assert.deepEqual(
    await checkEnvironmentIdentity({
      environment: "preview",
      database: readDatabase,
      bucket: () => Promise.reject(new Error("bucket unavailable")),
    }),
    { ok: false, source: "bucket", unreadable: true },
  );
});

void test("both markers are read at once, and the database's answer still comes first", async () => {
  let bucketAsked!: () => void;
  const asked = new Promise<void>((resolve) => (bucketAsked = resolve));
  assert.deepEqual(
    await checkEnvironmentIdentity({
      environment: "preview",
      // Settles only once the bucket has been asked too.
      database: () => asked.then(() => "production" as const),
      bucket: () => {
        bucketAsked();
        return Promise.reject(new Error("bucket unavailable"));
      },
    }),
    { ok: false, source: "database" },
  );
});

void test("one check runs per isolate even when called again", async () => {
  const counts = { checks: 0, database: 0, bucket: 0 };
  const check = createEnvironmentCheck(() => {
    counts.checks += 1;
    return checkEnvironmentIdentity({
      environment: "preview",
      database: () => {
        counts.database += 1;
        return Promise.resolve("preview");
      },
      bucket: () => {
        counts.bucket += 1;
        return Promise.resolve("preview");
      },
    });
  });
  assert.deepEqual(await check(), { ok: true });
  assert.deepEqual(await check(), { ok: true });
  assert.deepEqual(counts, { checks: 1, database: 1, bucket: 1 });
});

void test("a marker that could not be read is checked again on the next call", async () => {
  let reads = 0;
  const check = createEnvironmentCheck(() =>
    checkEnvironmentIdentity({
      environment: "preview",
      database: () => {
        reads += 1;
        return reads === 1
          ? Promise.reject(new Error("database briefly unreachable"))
          : Promise.resolve("preview");
      },
      bucket: () => Promise.resolve("preview"),
    }),
  );
  assert.equal((await check()).ok, false, "an unreadable marker still refuses");
  assert.deepEqual(await check(), { ok: true }, "a brief outage must not refuse forever");
  assert.equal(reads, 2);
  assert.deepEqual(await check(), { ok: true });
  assert.equal(reads, 2, "a good answer is kept");
});

void test("a marker naming another environment stays refused", async () => {
  let reads = 0;
  const check = createEnvironmentCheck(() =>
    checkEnvironmentIdentity({
      environment: "preview",
      database: () => {
        reads += 1;
        return Promise.resolve("production");
      },
      bucket: () => Promise.resolve("preview"),
    }),
  );
  assert.equal((await check()).ok, false);
  assert.equal((await check()).ok, false);
  assert.equal(reads, 1, "a definite mismatch is kept for the isolate");
});

void test("a login that is a member of an owning role cannot run as the app", async () => {
  const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
  const owner = `mytuums_owner_${suffix}`;
  const table = `zz_owned_${suffix}`;
  const client = await database.connect();
  try {
    await client.query(`create role ${owner} nologin`);
    await client.query(`create table public.${table} (id int)`);
    await client.query(`alter table public.${table} owner to ${owner}`);
    await client.query(`grant ${owner} to ${app.role}`);
    assert.deepEqual(
      await checkEnvironmentIdentity({
        environment: "preview",
        database: () => readDatabaseEnvironment(app.url),
        bucket: () => readBucketEnvironment(bucketWith("preview")),
      }),
      { ok: false, source: "database", reason: "database_role_owns_schema" },
    );
  } finally {
    await client.query(`drop table if exists public.${table}`);
    await client.query(`drop role if exists ${owner}`);
    client.release();
  }
});

const roleName = (prefix: string): string =>
  `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 10)}`;

/** A real app role plus one extra privilege, in its own disposable database. */
async function refusesWithExtraPrivilege(
  setup: (client: pg.PoolClient, name: string, role: string) => Promise<void>,
  extraRole?: string,
): Promise<void> {
  const db = await createPgTestDatabase();
  const appRole = await createPgAppRole(db);
  const client = await db.connect();
  try {
    await setup(client, db.name, appRole.role);
    await assert.rejects(readDatabaseEnvironment(appRole.url), DatabaseRoleOwnsSchemaError);
  } finally {
    client.release();
    // Grants depend on the database, so it must go before either role.
    await db.drop();
    await appRole.drop();
    if (extraRole) {
      const admin = new pg.Client({ connectionString: pgTestAdminUrl() });
      await admin.connect();
      try {
        await admin.query(`drop role if exists ${extraRole}`);
      } finally {
        await admin.end();
      }
    }
  }
}

void test("a login with CREATE on the database cannot run as the app", async () => {
  await refusesWithExtraPrivilege(async (client, name, role) => {
    await client.query(`grant create on database "${name}" to ${role}`);
  });
});

void test("a login with CREATE on schema public cannot run as the app", async () => {
  await refusesWithExtraPrivilege(async (client, _name, role) => {
    await client.query(`grant create on schema public to ${role}`);
  });
});

void test("a login that is a member of a superuser role cannot run as the app", async () => {
  const superuser = roleName("mytuums_super");
  await refusesWithExtraPrivilege(async (client, _name, role) => {
    await client.query(`create role ${superuser} superuser nologin`);
    await client.query(`grant ${superuser} to ${role}`);
  }, superuser);
});
