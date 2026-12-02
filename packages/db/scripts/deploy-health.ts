import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

const healthy = z.object({ status: z.literal("ok") });

/** A just-deployed Worker can answer briefly with an old or unavailable version. */
export async function waitForHealthy(origin: string, send: typeof fetch = fetch): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await send(`${origin}/health`, {
        // Another page's answer is not this deployment's health.
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok && healthy.safeParse(await response.json()).success) {
        console.log(`${origin}/health reports ok.`);
        return;
      }
      await response.body?.cancel().catch(() => {});
    } catch {
      // Retry until the deadline; the last failure names the target on its own.
    }
    await delay(3000);
  }
  throw new Error(`${origin}/health did not report ok within 60 seconds after deployment.`);
}
