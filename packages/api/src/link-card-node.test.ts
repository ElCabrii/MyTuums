import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createLinkFetchTransport } from "./link-card-node.js";

describe("Node link transport on real sockets", () => {
  it("uses the dispatcher to reject a hostname resolving to loopback and still fetches a literal", async () => {
    let requests = 0;
    const server = createServer((_request, response) => {
      requests += 1;
      response.end("ok");
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    // SAFETY: this server listens on a TCP address, not a Unix socket.
    const address = server.address() as AddressInfo;
    const transport = createLinkFetchTransport();
    const init = { signal: AbortSignal.timeout(2000) };
    try {
      await expect(
        transport.fetch(new URL(`http://localhost:${address.port}/`), init),
      ).rejects.toMatchObject({
        cause: { message: "connect-time refusal: localhost re-resolved outside global unicast" },
      });
      expect(requests).toBe(0);
      const response = await transport.fetch(new URL(`http://127.0.0.1:${address.port}/`), init);
      expect(await response.text()).toBe("ok");
      expect(requests).toBe(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it("rejects a self-signed TLS certificate", async () => {
    const server = createHttpsServer(
      {
        key: readFileSync(new URL("./testing/link-tls/key.pem", import.meta.url)),
        cert: readFileSync(new URL("./testing/link-tls/cert.pem", import.meta.url)),
      },
      (_request, response) => response.end("must not be received"),
    ).listen(0, "127.0.0.1");
    await once(server, "listening");
    // SAFETY: this server listens on a TCP address, not a Unix socket.
    const address = server.address() as AddressInfo;
    try {
      await expect(
        createLinkFetchTransport().fetch(new URL(`https://127.0.0.1:${address.port}/`), {
          signal: AbortSignal.timeout(2000),
        }),
      ).rejects.toMatchObject({ cause: { code: "DEPTH_ZERO_SELF_SIGNED_CERT" } });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
