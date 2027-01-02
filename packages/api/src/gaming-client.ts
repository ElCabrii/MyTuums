import {
  COMMON_ERRORS,
  gamingInternalContract,
  gamingInternalPhase1bContract,
  type GamingInternalService,
} from "@my-tuums/gaming-contract";
import { reportGamingCallFailed, type GamingCallFailure } from "@my-tuums/observability";
import type { z } from "zod";

/**
 * The only way Core calls the private MyTuums-Gaming service. Every failure to
 * get a usable answer comes back as `UNAVAILABLE`, so a Gaming outage degrades
 * gaming features and nothing else. Never call it inside a transaction: a slow
 * answer would hold the row locks.
 */

const contract = { ...gamingInternalContract, ...gamingInternalPhase1bContract };
type Contract = typeof contract;
export type GamingMethod = keyof Contract;
type GamingInput<M extends GamingMethod> = z.input<Contract[M]["input"]>;
interface Unavailable {
  ok: false;
  error: { code: "UNAVAILABLE"; retryAfterSeconds?: number };
}
type GamingResult<M extends GamingMethod> = z.output<Contract[M]["result"]> | Unavailable;

/** How long a request waits. The jobs Worker has nobody waiting and allows ten seconds. */
const TIMEOUT_MS = {
  getUserGamingSummary: 800,
  getGameData: 800,
  getSteamLibrary: 1_500,
  listRecentMatches: 1_500,
  getSharedMatches: 1_500,
  getMatchCard: 2_000,
  listCs2Matches: 1_500,
  getSharedCs2Matches: 1_500,
  getCs2MatchCard: 2_000,
  listDota2Matches: 1_500,
  getSharedDota2Matches: 1_500,
  getDota2MatchCard: 2_000,
  beginLink: 2_000,
  requestRefresh: 2_000,
  unlinkAccount: 2_000,
  updateLinkPreferences: 2_000,
  linkAccount: 12_000,
  reconcileLinks: 10_000,
} satisfies Record<GamingMethod, number>;
const JOBS_TIMEOUT_MS = 10_000;

const UNAVAILABLE: Unavailable = { ok: false, error: { code: "UNAVAILABLE" } };

export interface GamingClient {
  /** `deadline` is when Gaming must stop committing; it defaults to the call's own timeout. */
  call<M extends GamingMethod>(
    method: M,
    input: GamingInput<M>,
    deadline?: Date,
  ): Promise<GamingResult<M>>;
}

export function createGamingClient(
  binding: GamingInternalService | undefined,
  { service, requestId }: { service: "server" | "jobs"; requestId: string },
): GamingClient {
  /** One try. Null means no answer came, so Gaming may or may not have done the work. */
  async function attempt<M extends GamingMethod>(
    gaming: GamingInternalService,
    method: M,
    input: GamingInput<M>,
    deadline: Date,
    timeoutMs: number,
  ): Promise<GamingResult<M> | null> {
    const started = Date.now();
    const failed = (outcome: GamingCallFailure["outcome"]) => {
      reportGamingCallFailed(service, { method, outcome, durationMs: Date.now() - started });
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(resolve, timeoutMs, null);
      });
      const answer = await Promise.race([
        // Gaming may be older than an optional method: without one there is no answer to parse.
        // SAFETY: `input` is this method's own input; indexing by a generic name loses the pairing.
        gaming[method]?.({ requestId, deadline: deadline.toISOString() }, input as never),
        timeout,
      ]);
      if (answer === null) {
        failed("timeout");
        return null;
      }
      const parsed = contract[method].result.safeParse(answer);
      if (!parsed.success) {
        failed("invalid_output");
        return UNAVAILABLE;
      }
      const result = parsed.data;
      if (!result.ok) {
        const common = COMMON_ERRORS.find((code) => code === result.error.code);
        if (common === "UNAVAILABLE") failed("unavailable");
        else if (common === "MAINTENANCE") failed("maintenance");
        else if (common === "INVALID_ARGUMENT") failed("invalid_argument");
      }
      // SAFETY: parsed by this method's own schema, one line up.
      return result as GamingResult<M>;
    } catch {
      failed("threw");
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async call(method, input, deadline) {
      if (!binding) {
        reportGamingCallFailed(service, { method, outcome: "unbound", durationMs: 0 });
        return UNAVAILABLE;
      }
      const limit = service === "jobs" ? JOBS_TIMEOUT_MS : TIMEOUT_MS[method];
      const until = deadline ?? new Date(Date.now() + limit);
      // Only linking is tried twice: Gaming answers a repeated link ID with the
      // first try's outcome, and Steam would refuse the same proof in a new link.
      for (let tries = method === "linkAccount" ? 2 : 1; tries > 0; tries -= 1) {
        const timeoutMs = Math.min(limit, until.getTime() - Date.now());
        if (timeoutMs <= 0) break;
        const result = await attempt(binding, method, input, until, timeoutMs);
        if (result) return result;
      }
      return UNAVAILABLE;
    },
  };
}
