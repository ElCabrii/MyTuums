import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { brotliCompressSync, constants, gzipSync, zstdCompressSync } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import { getGlobalDispatcher } from "undici";
import { describe, expect, it } from "vitest";
import { createLinkFetchTransport } from "./link-card-node.js";
import { readCappedLinkBody } from "./link-card-http.js";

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
    const globalDispatcher = getGlobalDispatcher();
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
      expect(getGlobalDispatcher()).toBe(globalDispatcher);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it.each([
    ["gzip", gzipSync],
    [
      "br",
      (bytes: Buffer) =>
        brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }),
    ],
    ["zstd", zstdCompressSync],
    ["identity", (bytes: Buffer) => bytes],
  ])(
    "cancels a slow oversized %s response before the server finishes sending",
    async (encoding, compress) => {
      const body = compress(Buffer.concat([Buffer.alloc(1024 * 1024), randomBytes(256 * 1024)]));
      const maxBytes = 8192;
      let bytesSent = 0;
      let socketClosed = () => {};
      const closed = new Promise<void>((resolve) => {
        socketClosed = resolve;
      });
      const server = createServer((request, response) => {
        request.socket.once("close", socketClosed);
        response.writeHead(200, { "content-encoding": encoding });
        const timer = setInterval(() => {
          const next = Math.min(bytesSent + 512, body.length);
          response.write(body.subarray(bytesSent, next));
          bytesSent = next;
          if (bytesSent === body.length) {
            clearInterval(timer);
            response.end();
          }
        }, 2);
        response.once("close", () => clearInterval(timer));
      }).listen(0, "127.0.0.1");
      await once(server, "listening");
      // SAFETY: this server listens on a TCP address, not a Unix socket.
      const address = server.address() as AddressInfo;
      try {
        // The transport fetch seam accepts a literal directly; the production guard
        // separately refuses loopback before calling it.
        const response = await createLinkFetchTransport().fetch(
          new URL(`http://127.0.0.1:${address.port}/`),
          { signal: AbortSignal.timeout(5000) },
        );
        expect(await readCappedLinkBody(response, maxBytes, Date.now() + 5000)).toBe("oversized");
        await Promise.race([
          closed,
          delay(5000, undefined, { ref: false }).then(() => {
            throw new Error("socket did not close");
          }),
        ]);
        expect(bytesSent).toBeLessThan(body.length);
        if (encoding !== "identity") expect(bytesSent).toBeLessThan(maxBytes);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    },
  );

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
