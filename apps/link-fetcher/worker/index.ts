import { readCappedLinkBody } from "../../../packages/api/src/link-card-http.js";
import { Container, type StopParams } from "@cloudflare/containers";
import { WorkerEntrypoint } from "cloudflare:workers";
import { ContainerLog, observeLinkFetch } from "./telemetry.js";

export class LinkFetcherContainer extends Container {
  defaultPort = 8080;
  sleepAfter = "60s";
  readonly #log = new ContainerLog();

  override onStart(): void {
    this.#log.started();
  }

  override async onActivityExpired(): Promise<void> {
    this.#log.idle();
    await super.onActivityExpired();
  }

  override onStop({ exitCode, reason }: StopParams): void {
    this.#log.stopped(exitCode, reason);
  }

  /** Replaces the default, which logs the raw error. The library throws its own copy. */
  override onError(cause: unknown): void {
    this.#log.failed(cause);
  }
}

/** Only explicitly bound Workers can call this entrypoint. It receives no user headers. */
export class LinkFetchService extends WorkerEntrypoint<LinkEnv> {
  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method !== "POST" || (path !== "/lookup" && path !== "/fetch"))
      return new Response(null, { status: 404 });
    return observeLinkFetch(path.slice(1), async () => {
      const input = await readCappedLinkBody(new Response(request.body), 8192, Date.now() + 5000);
      if (input === "timeout" || input === "oversized" || input === "network")
        return new Response(null, { status: 413 });
      return this.env.CONTAINER.getByName("links").fetch(
        new Request(`http://container${path}`, {
          method: "POST",
          body: input,
          headers: { "content-type": "application/json" },
        }),
      );
    });
  }
}

export default {
  fetch(): Response {
    return new Response(null, { status: 404 });
  },
};
