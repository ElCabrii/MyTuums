import assert from "node:assert/strict";
import { test } from "node:test";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_readConfig } from "wrangler";

/**
 * Plan 003 items 3 and 6: the hosted Workers run on Postgres, so their wrangler
 * configs are checked directly — no D1 or Hyperdrive binding, the Postgres
 * entry, placement near the database, and the unchanged names, routes, buckets,
 * vars and secrets a deployment depends on. A leftover D1 or Hyperdrive
 * binding, a moved route or bucket, a dropped secret or a disabled maintenance
 * var fails here.
 */
const root = fileURLToPath(new URL("../../../", import.meta.url));

const serverSecrets = [
  "BETTER_AUTH_SECRET",
  "APPEAL_TOKEN_SECRET",
  "STREAM_API_TOKEN",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "DISCORD_CLIENT_ID",
  "DISCORD_CLIENT_SECRET",
  "TWITCH_CLIENT_ID",
  "TWITCH_CLIENT_SECRET",
];
const jobsSecrets = [
  "STREAM_API_TOKEN",
  "IGDB_CLIENT_ID",
  "IGDB_CLIENT_SECRET",
  "APPEAL_TOKEN_SECRET",
];

const cases = [
  {
    app: "server",
    target: "preview",
    name: "mytuums-preview-app",
    entry: "worker/index.ts",
    routes: [{ pattern: "preview.mytuums.com", custom_domain: true }],
    bucket: "mytuums-preview-media",
    webOrigin: "https://preview.mytuums.com",
    secrets: serverSecrets,
  },
  {
    app: "server",
    target: "production",
    name: "mytuums-production-app",
    entry: "worker/index.ts",
    routes: [{ pattern: "mytuums.com", custom_domain: true }],
    bucket: "mytuums-production-media",
    webOrigin: "https://mytuums.com",
    secrets: serverSecrets,
  },
  {
    app: "jobs",
    target: "preview",
    name: "mytuums-preview-jobs",
    entry: "src/index.ts",
    // SAFETY: the jobs Workers have no custom-domain routes; the empty list is the expectation.
    routes: [] as { pattern: string; custom_domain: boolean }[],
    bucket: "mytuums-preview-media",
    webOrigin: "https://preview.mytuums.com",
    secrets: jobsSecrets,
  },
  {
    app: "jobs",
    target: "production",
    name: "mytuums-production-jobs",
    entry: "src/index.ts",
    // SAFETY: the jobs Workers have no custom-domain routes; the empty list is the expectation.
    routes: [] as { pattern: string; custom_domain: boolean }[],
    bucket: "mytuums-production-media",
    webOrigin: "https://mytuums.com",
    secrets: jobsSecrets,
  },
] as const;

interface WranglerConfig {
  main?: string;
  name?: string;
  routes?: { pattern: string; custom_domain?: boolean }[];
  d1_databases?: unknown[];
  hyperdrive?: unknown[];
  placement?: { region?: string };
  r2_buckets?: { binding: string; bucket_name: string; jurisdiction: string }[];
  services?: {
    binding: string;
    service: string;
    entrypoint?: string;
    props?: { caller?: string; environment?: string };
  }[];
  vars?: Record<string, string>;
  secrets?: { required?: string[] };
  upload_source_maps?: boolean;
  observability?: {
    enabled?: boolean;
    redact_query_string?: boolean;
    issues?: { enabled?: boolean };
    logs?: { enabled?: boolean; invocation_logs?: boolean };
    traces?: { enabled?: boolean };
  };
}

function read(config: string): WranglerConfig {
  // SAFETY: Wrangler's own reader returns this configuration shape.
  return unstable_readConfig({ config }) as WranglerConfig;
}

void test("each hosted Postgres config keeps its deployment shape and binds no D1 or Hyperdrive", () => {
  for (const item of cases) {
    const directory = `${root}apps/${item.app}`;
    const config = read(`${directory}/wrangler.${item.target}.jsonc`);
    const where = `${item.app} ${item.target}`;

    // SAFETY: absent bindings default to an empty list; anything declared fails.
    assert.deepEqual(config.d1_databases ?? [], [], `${where} still binds D1`);
    // SAFETY: absent bindings default to an empty list; anything declared fails.
    assert.deepEqual(config.hyperdrive ?? [], [], `${where} still binds Hyperdrive`);
    assert.equal(config.name, item.name, `${where} changed name`);
    assert.ok(config.main);
    assert.equal(relative(directory, config.main), item.entry, `${where} changed entry`);
    assert.deepEqual(
      config.placement,
      { region: "aws:eu-central-1" },
      `${where} moved away from the database`,
    );
    assert.deepEqual(config.routes ?? [], item.routes, `${where} changed routes`);
    assert.deepEqual(
      config.r2_buckets?.map((bucket) => ({
        binding: bucket.binding,
        bucket_name: bucket.bucket_name,
        jurisdiction: bucket.jurisdiction,
      })) ?? [],
      [{ binding: "MEDIA", bucket_name: item.bucket, jurisdiction: "eu" }],
      `${where} changed media bucket`,
    );
    assert.equal(config.vars?.MAINTENANCE_MODE, "off", `${where} does not pin MAINTENANCE_MODE`);
    // Committing "off" is how the erasures are stopped, so only a typo fails.
    if (item.app === "jobs")
      assert.match(config.vars?.CONTENT_ERASURE ?? "", /^(on|off)$/, `${where} CONTENT_ERASURE`);
    assert.equal(config.vars?.WEB_ORIGIN, item.webOrigin, `${where} changed WEB_ORIGIN`);
    assert.deepEqual(
      config.secrets?.required ?? [],
      item.secrets,
      `${where} changed required secrets`,
    );
    const gamingBinding = config.services?.find((service) => service.binding === "GAMING_API");
    assert.deepEqual(
      gamingBinding && {
        binding: gamingBinding.binding,
        service: gamingBinding.service,
        entrypoint: gamingBinding.entrypoint,
        props: gamingBinding.props,
      },
      {
        binding: "GAMING_API",
        service: `mytuums-gaming-${item.target}-api`,
        entrypoint: "GamingInternalService",
        props: {
          caller: item.app === "server" ? "core-app" : "core-jobs",
          environment: item.target,
        },
      },
      `${where} changed GAMING_API service binding`,
    );
  }
});

// Trace spans record what our events never do: paths holding reset tokens, push endpoints,
// R2 keys, User-Agent and location. Turning them on needs a privacy review first.
void test("every hosted Worker sends logs and issues to Cloudflare, without URLs or traces", () => {
  for (const worker of [
    "server/wrangler.preview",
    "server/wrangler.production",
    "jobs/wrangler.preview",
    "jobs/wrangler.production",
    "link-fetcher/wrangler.preview",
    "link-fetcher/wrangler.production",
    // Branding has no preview Worker.
    "branding/wrangler.production",
  ]) {
    const { observability, upload_source_maps } = read(`${root}apps/${worker}.jsonc`);
    assert.deepEqual(
      {
        enabled: observability?.enabled,
        redactQueryString: observability?.redact_query_string,
        issues: observability?.issues?.enabled,
        logs: observability?.logs?.enabled,
        invocationLogs: observability?.logs?.invocation_logs,
        traces: observability?.traces?.enabled,
        sourceMaps: upload_source_maps,
      },
      {
        enabled: true,
        redactQueryString: true,
        issues: true,
        logs: true,
        invocationLogs: false,
        traces: false,
        sourceMaps: true,
      },
      worker,
    );
  }
});
