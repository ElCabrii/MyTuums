import type { OutgoingEmail } from "@my-tuums/auth";
import type { Auth } from "@my-tuums/auth";
import type { PgDatabase } from "@my-tuums/db";
import type { GamingInternalService } from "@my-tuums/gaming-contract";
import type { LinkFetchTransport } from "./link-card-http.js";
import type { MatchCardTokenSigner } from "./match-card.js";
import type { SteamGameCardTokenSigner } from "./steam-game-card.js";
import type { MessageNotifier } from "./message-events.js";
import type { RateLimiter } from "./rate-limit.js";
import type { ObjectStorage } from "./object-storage.js";
import type { JobDispatcher } from "./jobs.js";
import type { VideoUploads } from "./video-uploads.js";

import type { AppealTokenSigner } from "./appeal-token.js";

type Session = Awaited<ReturnType<Auth["api"]["getSession"]>>;

/** The session user the route gates check (`rest/middleware.ts`). */
export type SessionUser = NonNullable<Session>["user"];

export interface EmailSender {
  send: (email: OutgoingEmail) => Promise<void>;
}

/** Environment dependencies are bound by the HTTP entrypoint, never at import time. */
export interface ApiServices {
  db: PgDatabase;
  rateLimiter: RateLimiter;
  storage: ObjectStorage | null;
  videoUploads: VideoUploads | null;
  /**
   * The video Workflow dispatcher, null where no VIDEO_WORKFLOW binding
   * exists (tests without one). Sending a message needs it directly: a video
   * message's job intent commits inside the send batch, so dispatch must be
   * reachable there — `videoUploads` owns its own submits' dispatches.
   */
  videoJobs: JobDispatcher | null;
  linkTransport: LinkFetchTransport;
  emailSender: EmailSender;
  /** Null where no MessageHub binding exists (jobs, tests without one). */
  messageNotifier: MessageNotifier | null;
  /** The private MyTuums-Gaming service. Absent until it is deployed: gaming features then degrade. */
  gaming?: GamingInternalService;
  /** Public VAPID key; absent environments cannot subscribe browsers. */
  webPushPublicKey?: string;
  webOrigin: string;
  appealToken: AppealTokenSigner;
  matchCardToken: MatchCardTokenSigner;
  steamGameCardToken: SteamGameCardTokenSigner;
  /**
   * Set while MAINTENANCE_MODE is `writes-blocked`. Reads that would
   * otherwise refresh a cache or write on a miss check this and serve only
   * what is stored, so the export and the copy see a still database.
   */
  writesBlocked?: boolean;
  /**
   * Finishes a promise after the answer (`waitUntil`), so the answer's timing says
   * nothing about it. Without it, answers wait: tests read the mail right away.
   */
  runInBackground?: (promise: Promise<unknown>) => void;
}

export interface Context extends ApiServices {
  session: Session;
  /** The signed-in caller, when there is one. */
  user?: SessionUser;
  requestId: string;
  /** The HTTP boundary must establish trusted client identity before passing these headers. */
  headers?: Headers;
}

export async function createContext({
  auth,
  headers,
  requestId,
  ...services
}: ApiServices & {
  auth: Pick<Auth, "api">;
  headers: Headers;
  requestId: string;
}): Promise<Context> {
  const session = await auth.api.getSession({ headers });
  return { ...services, session, requestId, headers };
}
