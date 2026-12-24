import timers from "node:timers/promises";
import { z } from "zod";

const healthy = z.object({ status: z.literal("ok"), release: z.string().optional() });

/**
 * A just-deployed Worker can answer briefly with an old or unavailable version. With a `release`,
 * a report that names another one is an old version; a report that names none still passes.
 */
export async function waitForHealthy(
  origin: string,
  send: typeof fetch = fetch,
  { headers, release }: { headers?: Record<string, string>; release?: string } = {},
): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await send(`${origin}/health`, {
        headers,
        // Another page's answer is not this deployment's health.
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) {
        const report = healthy.safeParse(await response.json());
        if (report.success && (!release || (report.data.release ?? release) === release)) {
          console.log(`${origin}/health reports ok.`);
          return;
        }
      }
      await response.body?.cancel().catch(() => {});
    } catch {
      // Retry until the deadline; the last failure names the target on its own.
    }
    await timers.setTimeout(3000);
  }
  throw new Error(
    `${origin}/health did not report ok${release ? ` for ${release}` : ""} within 60 seconds after deployment.`,
  );
}
