import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare, type WorkerdStructuredLog } from "miniflare";
import { unstable_readConfig as readConfig } from "wrangler";
import { expect, it } from "vitest";
import { z } from "zod";

it("reports a failed start by class only, then answers 503", async () => {
  const config = z
    .object({ compatibility_date: z.string(), compatibility_flags: z.array(z.string()) })
    .parse(
      readConfig({
        config: fileURLToPath(new URL("../wrangler.production.jsonc", import.meta.url)),
      }),
    );
  const contents = await readFile(new URL("../.wrangler/dist/index.js", import.meta.url), "utf8");
  const logs: WorkerdStructuredLog[] = [];
  const runtime = new Miniflare({
    handleStructuredLogs: (log) => {
      logs.push(log);
    },
    workers: [
      {
        config: {
          name: "start-failure-test",
          compatibilityDate: config.compatibility_date,
          compatibilityFlags: config.compatibility_flags,
          manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents } } },
          // Everything else the configuration needs is missing: that is the failure.
          env: { WEB_ORIGIN: { type: "json", value: "https://private.example.test" } },
        },
      },
    ],
  });
  try {
    const response = await runtime.dispatchFetch("https://mytuums.com/");
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("Service unavailable");
    const written = () => JSON.stringify(logs);
    await expect.poll(written).toContain("application_initialization_failed");
    expect(written()).toContain("ZodError");
    expect(written()).toContain(response.headers.get("x-request-id"));
    expect(written()).not.toContain("private.example.test");
  } finally {
    await runtime.dispose();
  }
});
