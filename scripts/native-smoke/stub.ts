// Loopback stand-in for /api/v1 used by the native client smoke programs.
// Prints its port, then answers:
//   GET /api/v1/games/missing   -> the API's 404 error body
//   GET /api/v1/games/future    -> a 404 whose error code no client knows yet
//   PUT /api/v1/me/images/avatar -> the Content-Type each multipart part arrived with
//   GET /api/v1/me               -> an account with null in every field that allows it
//   POST /api/v1/posts           -> the post, when the API's own schema accepts the form
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type createPostResultSchema,
  createPostRoute,
} from "../../packages/api/src/rest/posts/contract.js";
import type { meSchema } from "../../packages/api/src/rest/users/contract.js";

type Account = ReturnType<typeof meSchema.parse>;
type CreatedPost = ReturnType<typeof createPostResultSchema.parse>;
type Reply =
  | { error: { code: string; message: string; details?: { slug: string } | null } }
  | { kind: "avatar"; url: string; originalUrl: string }
  | Account
  | CreatedPost;

const account: Account = {
  id: "account-1",
  name: "Ann",
  email: "ann@example.test",
  emailVerified: true,
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  image: null,
  username: null,
  displayUsername: null,
  role: null,
  banned: null,
  banReason: null,
  banExpires: null,
  twoFactorEnabled: null,
  lastLoginMethod: null,
  dateOfBirth: null,
  bio: null,
  bannerImage: null,
  imageOriginal: null,
  bannerImageOriginal: null,
  themePreference: null,
  localePreference: null,
  legalAcceptedAt: null,
  legalVersion: null,
  isPrivate: null,
};

const postForm = createPostRoute.request.body.content["multipart/form-data"].schema;
const createdPost = (form: ReturnType<typeof postForm.parse>): CreatedPost => ({
  id: "0d97ee29-7896-4c53-9161-c54fc1ca1b51",
  content: form.content,
  removed: false,
  deleted: false,
  removedReason: null,
  unavailable: false,
  accountDeleted: false,
  private: false,
  createdAt: "2026-12-01T10:00:00.000Z",
  editedAt: null,
  parentId: form.parentId ?? null,
  quotedPostId: null,
  attachments: [],
  matchCard: {
    version: 1,
    game: "lol",
    matchId: "EUW1_7012345678",
    matchStartedAt: "2026-12-01T09:00:00.000Z",
    card: {
      matchId: "EUW1_7012345678",
      game: "lol",
      queue: "Ranked Solo/Duo",
      patch: "16.24",
      startedAt: "2026-12-01T09:00:00.000Z",
      durationSeconds: 1_920,
      result: "win",
      placement: null,
      unit: { id: "103", name: "Ahri", iconKey: null },
      stats: { kills: 7, deaths: 2, assists: 9, cs: 201 },
      traits: [],
    },
  },
  // The API answers at most one card on a post; this one has all four, to decode each.
  cs2MatchCard: {
    matchId: "1-6f0c2f5e",
    matchStartedAt: "2026-12-01T09:00:00.000Z",
    card: {
      matchId: "1-6f0c2f5e",
      roomId: "1-6f0c2f5e",
      map: "de_mirage",
      finishedAt: "2026-12-01T09:00:00.000Z",
      result: "win",
      roundsWon: 13,
      roundsLost: 9,
      kills: 21,
      deaths: 14,
      assists: 5,
      headshotPercent: 47,
      mvps: 3,
      adr: null,
    },
  },
  dota2MatchCard: {
    card: {
      matchId: "8612345678",
      startedAt: "2026-12-01T09:00:00.000Z",
      durationSeconds: 2_050,
      hero: { id: 90, name: "Keeper of the Light" },
      // A number that no client has a name for.
      gameMode: 99,
      isRanked: false,
      side: "radiant",
      result: "win",
      kills: 12,
      deaths: 3,
      assists: 8,
      lastHits: 210,
      denies: 14,
      goldPerMinute: 612,
      experiencePerMinute: 701,
    },
  },
  // Every nullable field of it null: an unmatched game whose owner has achievements off.
  steamGameCard: {
    appId: 70,
    name: "Half-Life",
    playtimeMinutes: 14_940,
    achievements: null,
    capturedAt: "2026-12-01T08:00:00.000Z",
    game: null,
  },
  author: { id: "account-1", name: "Ann", username: null, displayUsername: null, image: null },
  likeCount: 0,
  replyCount: 0,
  repostCount: 0,
  viewerHasLiked: false,
  viewerHasReposted: false,
  viewerHasBookmarked: false,
  repostedBy: null,
});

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
    if (req.method === "GET" && url === "/api/v1/me") {
      json(200, account);
      return;
    }
    if (req.method === "POST" && url === "/api/v1/posts") {
      new Response(Buffer.concat(chunks), {
        headers: { "content-type": req.headers["content-type"] ?? "" },
      })
        .formData()
        .then((form) => postForm.parse(Object.fromEntries(form)))
        .then(
          (form) => json(200, createdPost(form)),
          (cause: Error) => json(400, { error: { code: "BAD_REQUEST", message: cause.message } }),
        );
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
