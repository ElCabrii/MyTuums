import { afterEach, expect, it, vi } from "vitest";
import { ContainerLog, observeLinkFetch } from "./telemetry.js";

afterEach(() => vi.restoreAllMocks());

function captureLogs() {
  return {
    error: vi.spyOn(console, "error").mockImplementation(() => {}),
    warn: vi.spyOn(console, "warn").mockImplementation(() => {}),
    log: vi.spyOn(console, "log").mockImplementation(() => {}),
  };
}

const answer = (status: number) =>
  observeLinkFetch("fetch", () => Promise.resolve(new Response(null, { status })));

it("logs failed and refused fetches without their target", async () => {
  const logs = captureLogs();
  expect((await answer(200)).status).toBe(200);
  for (const spy of Object.values(logs)) expect(spy).not.toHaveBeenCalled();

  // A dead or refused link is a warning; only our own failures log an error.
  expect((await answer(502)).status).toBe(502);
  expect(logs.error).not.toHaveBeenCalled();
  expect(logs.warn).toHaveBeenLastCalledWith(
    expect.objectContaining({ event: "link_fetch_failed", status: 502 }),
  );
  for (const status of [500, 503, 504]) {
    expect((await answer(status)).status).toBe(status);
    expect(logs.error).toHaveBeenLastCalledWith(
      expect.objectContaining({ event: "link_fetch_failed", operation: "fetch", status }),
    );
  }
  await answer(400);
  expect(logs.warn).toHaveBeenLastCalledWith(
    expect.objectContaining({ event: "link_fetch_rejected", statusClass: "4xx" }),
  );
  const outage = new TypeError("cannot reach https://private-target.example/secret");
  await expect(observeLinkFetch("fetch", () => Promise.reject(outage))).rejects.toBe(outage);
  expect(logs.error).toHaveBeenLastCalledWith(
    expect.objectContaining({ event: "link_fetch_failed", errorClass: "TypeError" }),
  );
  expect(JSON.stringify([logs.error.mock.calls, logs.warn.mock.calls])).not.toContain("private");
});

it("tells a crashed container from one that stopped because it was idle", () => {
  const logs = captureLogs();
  const container = new ContainerLog();
  container.stopped(1, "exit");
  container.stopped(137, "exit");
  const stopped = { event: "link_fetcher_container_stopped", level: "error" };
  expect(logs.error.mock.calls).toMatchObject([
    [{ ...stopped, exitCode: 1 }],
    [{ ...stopped, exitCode: 137 }],
  ]);

  container.idle();
  for (const exitCode of [137, 143, 0]) container.stopped(exitCode, "exit");
  expect(logs.error).toHaveBeenCalledTimes(2);
  expect(logs.log).toHaveBeenCalledTimes(3);
  // A new start ends the idle stop: the next SIGKILL is a crash again.
  container.started();
  container.stopped(137, "exit");
  expect(logs.error).toHaveBeenCalledTimes(3);

  container.failed(new RangeError("private detail"));
  expect(logs.error).toHaveBeenLastCalledWith({
    event: "link_fetcher_container_error",
    service: "link-fetcher",
    component: "container",
    level: "error",
    errorClass: "RangeError",
  });
});
