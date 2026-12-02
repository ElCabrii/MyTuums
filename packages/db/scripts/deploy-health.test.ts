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
