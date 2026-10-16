import type { Auth, OutgoingEmail } from "@my-tuums/auth";
import type { Database } from "@my-tuums/db";
import type { LinkFetchTransport } from "./link-card-http.js";
import type { MessageNotifier } from "./message-events.js";
import type { RateLimiter } from "./rate-limit.js";
import type { ObjectStorage } from "./object-storage.js";
import type { JobDispatcher } from "./jobs.js";
import type { VideoUploads } from "./video-uploads.js";

import type { AppealTokenSigner } from "./appeal-token.js";
import type { ClientPolicy } from "./client.js";

type Session = Awaited<ReturnType<Auth["api"]["getSession"]>>;

/** The session user shared by the procedure authorization middleware. */
export type SessionUser = NonNullable<Session>["user"];

export interface EmailSender {
  send: (email: OutgoingEmail) => Promise<void>;
}

/** Environment dependencies are bound by the HTTP entrypoint, never at import time. */
export interface ApiServices {
  db: Database;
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
  /** What `client.config` publishes to app clients; defaults to no floors or optional features. */
  clientPolicy?: ClientPolicy;
  /**
   * Immediate app push delivery (the jobs Worker's `PushDispatch` entrypoint),
   * absent where no binding exists; the minute sweep delivers either way.
   */
  pushDispatch?: { deliver(): Promise<void> };
}

export interface Context extends ApiServices {
  session: Session;
  /** The auth instance, for the few procedures that act through Better Auth itself. */
  auth?: Auth;
  /** Set by procedure middleware after checking its authorization requirements. */
  user?: SessionUser;
  requestId: string;
  /** The HTTP boundary must establish trusted client identity before passing these headers. */
  headers?: Headers;
  /** Keeps post-response work (an immediate push kick) alive after the response. */
  waitUntil?: (promise: Promise<unknown>) => void;
}

export async function createContext({
  auth,
  headers,
  requestId,
  waitUntil,
  ...services
}: ApiServices & {
  auth: Auth;
  headers: Headers;
  requestId: string;
  waitUntil?: (promise: Promise<unknown>) => void;
}): Promise<Context> {
  const session = await auth.api.getSession({ headers });
  return { ...services, auth, session, requestId, headers, waitUntil };
}
