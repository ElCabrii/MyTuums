import { describe, expect, it } from "vitest";
import { workerResponseHeaders } from "./worker-response-headers.js";

const stream = "https://customer-test.cloudflarestream.com";

describe("workerResponseHeaders", () => {
  it("sets the four fixed security headers", async () => {
    const headers = await workerResponseHeaders({ streamOrigins: [] });
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
    expect(headers["X-Frame-Options"]).toBe("DENY");
    expect(headers["Strict-Transport-Security"]).toBe("max-age=31536000; includeSubDomains");
  });

  it("enforces a Content-Security-Policy covering the directives the app's code needs", async () => {
    const headers = await workerResponseHeaders({ streamOrigins: [] });
    const policy = headers["Content-Security-Policy"] ?? "";
    const directives = policy.split("; ");
    for (const directive of [
      "default-src 'self'",
      "base-uri 'self'",
      "object-src 'none'",
      "img-src 'self' blob:",
      "font-src 'self'",
      "style-src 'self' 'unsafe-inline' https://accounts.google.com",
      "connect-src 'self' https://accounts.google.com https://cloudflareinsights.com",
      "media-src 'self' blob:",
      "worker-src 'self' blob:",
      "frame-src https://accounts.google.com",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ])
      expect(directives).toContain(directive);
    const scriptSrc = directives.find((directive) => directive.startsWith("script-src "));
    expect(scriptSrc).toContain("'self'");
    expect(scriptSrc).toContain("https://accounts.google.com");
    expect(scriptSrc?.split(" ")).toContain("https://static.cloudflareinsights.com");
    expect(scriptSrc).toContain("'unsafe-hashes'");
    expect(scriptSrc).toMatch(/'sha256-[\w+/]+=*'/);
    expect(scriptSrc).not.toContain("blob:");
    expect(scriptSrc).not.toContain("googletagmanager.com");
    expect(policy).not.toContain("google-analytics.com");
    // Enforced, never report-only.
    expect(headers["Content-Security-Policy-Report-Only"]).toBeUndefined();
  });

  it("adds the configured stream origin to connect-src, media-src and img-src only", async () => {
    const headers = await workerResponseHeaders({ streamOrigins: [stream] });
    const directives = (headers["Content-Security-Policy"] ?? "").split("; ");
    expect(directives).toContain(
      `connect-src 'self' https://accounts.google.com https://cloudflareinsights.com ${stream}`,
    );
    expect(directives).toContain(`media-src 'self' blob: ${stream}`);
    expect(directives).toContain(`img-src 'self' blob: ${stream}`);
    expect(directives.find((directive) => directive.startsWith("script-src "))).not.toContain(
      stream,
    );
  });

  it("refuses a stream origin that is not plain https", async () => {
    await expect(
      workerResponseHeaders({ streamOrigins: ["http://insecure.example"] }),
    ).rejects.toThrow("Invalid media origin.");
    await expect(
      workerResponseHeaders({ streamOrigins: ["https://user:pass@example.test"] }),
    ).rejects.toThrow("Invalid media origin.");
  });
});
