import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { waitForHealthy } from "./deploy-health.js";

const ok = () => Promise.resolve(Response.json({ status: "ok" }));

await test("health retries until the deployed Worker reports ok", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const answers = [
    () => Promise.reject(new Error("connection refused")),
    () => Promise.resolve(Response.json({ status: "error" }, { status: 503 })),
    ok,
  ];
  let outcome = "pending";
  const result = waitForHealthy("https://mytuums.com", () => answers.shift()!()).then(
    () => {
      outcome = "passed";
    },
    () => {
      outcome = "rejected";
    },
  );
  await setImmediate();
  assert.equal(outcome, "pending");

  for (let attempt = 0; attempt < 2; attempt += 1) {
    t.mock.timers.tick(3000);
    await setImmediate();
  }
  await result;
  assert.equal(outcome, "passed");
});

await test("an unhealthy deployment fails clearly after sixty seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const result = waitForHealthy("https://mytuums.com", () =>
    Promise.resolve(Response.json({ status: "error" }, { status: 503 })),
  );
  const rejected = result.then(
    () => assert.fail("an unhealthy target must fail the deployment"),
    (error: Error) => error,
  );
  await setImmediate();
  t.mock.timers.tick(61_000);
  assert.match((await rejected).message, /https:\/\/mytuums\.com\/health did not report ok/);
});

await test("a 200 answer that is not the health report fails", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  for (const answer of [
    () => Response.json({ status: "error" }),
    () => new Response("<html>Log in</html>"),
  ]) {
    const rejected = waitForHealthy("https://mytuums.com", () => Promise.resolve(answer())).then(
      () => assert.fail("only the health report may pass"),
      (error: Error) => error,
    );
    await setImmediate();
    t.mock.timers.tick(61_000);
    assert.match((await rejected).message, /did not report ok/);
  }
});

await test("the health check never follows a redirect", async () => {
  let redirect: string | undefined;
  await waitForHealthy("https://mytuums.com", (_url, init) => {
    redirect = init?.redirect;
    return ok();
  });
  assert.equal(redirect, "manual");
});

// The version still being replaced reports ok too. One deployed before `/health` named releases
// names none.
await test("an expected release is waited for", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const release = "a".repeat(40);
  const report = (body: { release?: string }) => () =>
    Promise.resolve(Response.json({ status: "ok", ...body }));
  const answers = [report({}), report({ release: "b".repeat(40) }), report({ release })];
  const result = waitForHealthy("https://mytuums.com", () => answers.shift()!(), { release });
  for (const left of [2, 1]) {
    await setImmediate();
    assert.equal(answers.length, left);
    t.mock.timers.tick(3000);
  }
  await result;
  assert.equal(answers.length, 0);

  const rejected = assert.rejects(
    waitForHealthy("https://mytuums.com", report({ release: "b".repeat(40) }), { release }),
    new RegExp(`did not report ok for ${release}`),
  );
  await setImmediate();
  t.mock.timers.tick(61_000);
  await rejected;
});
