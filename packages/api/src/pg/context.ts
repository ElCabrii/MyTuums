import type { OutgoingEmail } from "@my-tuums/auth";
import type { PgAuth } from "@my-tuums/auth/pg";
import type { PgDatabase } from "@my-tuums/db/pg";
import type { LinkFetchTransport } from "../link-card-http.js";
import type { MessageNotifier } from "../message-events.js";
import type { RateLimiter } from "../rate-limit.js";
import type { ObjectStorage } from "../object-storage.js";
import type { JobDispatcher } from "./jobs.js";
import type { VideoUploads } from "./video-uploads.js";

import type { AppealTokenSigner } from "../appeal-token.js";

type Session = Awaited<ReturnType<PgAuth["api"]["getSession"]>>;

/** The session user shared by the procedure authorization middleware. */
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
   * exists (tests without one). `message.send` needs it directly: a video
   * message's job intent commits inside the send batch, so dispatch must be
   * reachable there — `videoUploads` owns its own submits' dispatches.
   */
  videoJobs: JobDispatcher | null;
  linkTransport: LinkFetchTransport;
  emailSender: EmailSender;
  /** Null where no MessageHub binding exists (jobs, tests without one). */
  messageNotifier: MessageNotifier | null;
  /** Public VAPID key; absent environments cannot subscribe browsers. */
  webPushPublicKey?: string;
  webOrigin: string;
  appealToken: AppealTokenSigner;
}

export interface Context extends ApiServices {
  session: Session;
  /** Set by procedure middleware after checking its authorization requirements. */
  user?: SessionUser;
  requestId: string;
  /** The HTTP boundary must establish trusted client identity before passing these headers. */
  headers?: Headers;
}

export async function createContext({
  auth,
  headers,
  requestId,
  sessionSource,
  ...services
}: ApiServices & {
  auth: Pick<PgAuth, "api">;
  headers: Headers;
  requestId: string;
  /** The request's one session lookup, shared with the page and media gates. */
  sessionSource?: Promise<Session>;
}): Promise<Context> {
  const session = await (sessionSource ?? auth.api.getSession({ headers }));
  return { ...services, session, requestId, headers };
}
