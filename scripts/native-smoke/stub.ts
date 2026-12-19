// Loopback stand-in for /api/v1 used by the native client smoke programs.
// Prints its port, then answers two requests:
//   GET /api/v1/games/missing   -> the API's 404 error body
//   GET /api/v1/games/future    -> a 404 whose error code no client knows yet
//   PUT /api/v1/me/images/avatar -> the Content-Type each multipart part arrived with
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

type Reply =
  | { error: { code: string; message: string; details?: { slug: string } | null } }
  | { kind: "avatar"; url: string; originalUrl: string };

const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    const json = (status: number, body: Reply) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const url = req.url ?? "";
    if (req.method === "GET" && url.startsWith("/api/v1/games/missing")) {
      json(404, {
        error: {
          code: "NOT_FOUND",
          message: "No such game",
          details: { slug: "missing" },
        },
      });
      return;
    }
    if (req.method === "GET" && url.startsWith("/api/v1/games/future")) {
      json(404, { error: { code: "SOME_FUTURE_CODE", message: "From the future", details: null } });
      return;
    }
    if (req.method === "PUT" && url === "/api/v1/me/images/avatar") {
      const boundary = /boundary=([^;]+)/.exec(req.headers["content-type"] ?? "")?.[1];
      const types: Record<string, string> = {};
      for (const part of Buffer.concat(chunks).toString("latin1").split(`--${boundary}`)) {
        const head = part.split("\r\n\r\n")[0] ?? "";
        const name = /name="([^"]+)"/.exec(head)?.[1];
        if (name) types[name] = /content-type: ([^\r\n]+)/i.exec(head)?.[1] ?? "none";
      }
      json(200, { kind: "avatar", url: types.display, originalUrl: types.original });
      return;
    }
    json(500, {
      error: {
        code: "INTERNAL_SERVER_ERROR",
        message: `unexpected ${req.method} ${url}`,
      },
    });
  });
});
server.listen(0, "127.0.0.1", () => {
  // SAFETY: the server listens on a TCP port, so address() is an AddressInfo.
  console.log((server.address() as AddressInfo).port);
});
