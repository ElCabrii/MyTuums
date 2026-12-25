import { afterEach, expect, it, vi } from "vitest";
import { createAnimatedGifVariant } from "@/lib/gif-variant-client";
import { resetMonitoringStateForTesting, setMonitoringAdapterForTesting } from "@/lib/monitoring";

afterEach(() => {
  setMonitoringAdapterForTesting(null);
  resetMonitoringStateForTesting();
  vi.unstubAllGlobals();
});

const target = { kind: "avatar", maxBytes: 1024 } as const;
const gif = () => new File(["GIF89a"], "wave.gif", { type: "image/gif" });

/** A worker that never answers: what a long GIF looks like while it is being encoded. */
function stubBusyWorkers() {
  const workers: { postMessage: () => void; terminate: () => void }[] = [];
  vi.stubGlobal(
    "Worker",
    class {
      postMessage = vi.fn();
      terminate = vi.fn();
      constructor() {
        workers.push(this);
      }
    },
  );
  return workers;
}

it("ends the worker when its caller cancels, which is not a failure to report", async () => {
  const workers = stubBusyWorkers();
  const reported = vi.fn();
  setMonitoringAdapterForTesting(reported);
  const controller = new AbortController();

  const variant = createAnimatedGifVariant(gif(), target, controller.signal);
  await vi.waitFor(() => expect(workers[0]?.postMessage).toHaveBeenCalled());
  expect(workers[0].terminate).not.toHaveBeenCalled();
  controller.abort();

  await expect(variant).rejects.toMatchObject({ name: "AbortError" });
  expect(workers[0].terminate).toHaveBeenCalledTimes(1);
  expect(reported).not.toHaveBeenCalled();
});

it("starts no worker for a GIF cancelled while its file was read", async () => {
  const workers = stubBusyWorkers();
  const controller = new AbortController();

  const variant = createAnimatedGifVariant(gif(), target, controller.signal);
  controller.abort();

  await expect(variant).rejects.toMatchObject({ name: "AbortError" });
  expect(workers).toHaveLength(0);
});
