import { z } from "zod";
import {
  LinkServiceUnavailableError,
  type LinkFetchTransport,
} from "../../../packages/api/src/link-card-http.js";

type LinkServiceInput = { hostname: string } | { url: string };

/**
 * Statuses that mean our service could not take the request: the container
 * platform (429, 500, 503) and the fetcher's own busy answer (503). The
 * fetcher's 502 is about the link itself and is not in this set.
 */
const UNAVAILABLE_STATUSES = new Set([429, 500, 503, 504]);

/** A private service binding carries only target URLs, never browser credentials. */
export function createWorkerLinkTransport(service: {
  fetch(request: Request): Promise<Response>;
}): LinkFetchTransport {
  async function call(path: string, input: LinkServiceInput, signal?: AbortSignal) {
    let response: Response;
    try {
      response = await service.fetch(
        new Request(`https://link-fetcher.internal${path}`, {
          method: "POST",
          body: JSON.stringify(input),
          headers: { "content-type": "application/json" },
          signal,
        }),
      );
    } catch (error) {
      // The caller's own deadline or abort is not a service failure.
      if (signal?.aborted) throw error;
      throw new LinkServiceUnavailableError();
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw UNAVAILABLE_STATUSES.has(response.status)
        ? new LinkServiceUnavailableError()
        : new Error("Link fetch unavailable.");
    }
    return response;
  }
  return {
    async lookup(hostname, init) {
      const response = await call("/lookup", { hostname }, init?.signal);
      return z.array(z.string()).parse(await response.json());
    },
    async fetch(url, init) {
      const response = await call("/fetch", { url: url.toString() }, init.signal);
      const status = Number(response.headers.get("x-link-status"));
      if (!Number.isInteger(status) || status < 200 || status > 599) {
        await response.body?.cancel();
        throw new Error("Invalid link fetch response.");
      }
      const headers = new Headers();
      for (const name of ["content-type", "location"]) {
        const value = response.headers.get(name);
        if (value) headers.set(name, value);
      }
      return new Response([204, 205, 304].includes(status) ? null : response.body, {
        status,
        headers,
      });
    },
  };
}
