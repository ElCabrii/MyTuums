import { createConnectValidatedLookup, createLinkFetchTransport } from "./link-card-node.js";
import { describe, expect, it } from "vitest";
import type { LookupAddress } from "node:dns";
import { setTimeout as delay } from "node:timers/promises";
import { LINK_CARD_HTML_MAX_BYTES } from "./constants.js";
import {
  decodeHtml,
  guardedLinkFetch,
  isGlobalUnicastAddress,
  LinkServiceUnavailableError,
  parseOpenGraphMetadata,
  type LinkFetchTransport,
} from "./link-card-http.js";

// ---------------------------------------------------------------------------
// isGlobalUnicastAddress — the SSRF address guard's core
// ---------------------------------------------------------------------------

describe("isGlobalUnicastAddress", () => {
  it.each([
    "93.184.216.34",
    "1.1.1.1",
    "172.32.0.1", // one octet past the private 172.16/12 block
    "192.169.0.1", // one octet past the private 192.168/16 block
  ])("accepts the global address %s", (address) => {
    expect(isGlobalUnicastAddress(address)).toBe(true);
  });

  it.each([
    ["127.0.0.1", "loopback"],
    ["127.8.8.8", "any loopback octet, not just .1"],
    ["10.0.0.1", "RFC 1918 10/8"],
    ["172.16.0.1", "RFC 1918 172.16/12 start"],
    ["172.31.255.255", "RFC 1918 172.16/12 end"],
    ["192.168.1.1", "RFC 1918 192.168/16"],
    ["169.254.169.254", "link-local, the cloud metadata address"],
    ["0.0.0.0", "this-network"],
    ["100.64.0.1", "CGNAT shared"],
    ["192.0.2.1", "TEST-NET-1 documentation"],
    ["198.51.100.7", "TEST-NET-2 documentation"],
    ["203.0.113.9", "TEST-NET-3 documentation"],
    ["198.18.0.5", "benchmarking"],
    ["224.0.0.1", "multicast"],
    ["240.0.0.1", "reserved"],
    ["255.255.255.255", "broadcast"],
  ])("refuses the %s (%s)", (address) => {
    expect(isGlobalUnicastAddress(address)).toBe(false);
  });

  it.each([
    ["2606:2800:220:1:248:1893:25c8:1946", "a real global address"],
    ["2a00:1450:4001:81b::200e", "compressed global address"],
  ])("accepts the global IPv6 address %s (%s)", (address) => {
    expect(isGlobalUnicastAddress(address)).toBe(true);
  });

  // These pin the shape of the IPv6 rule (inside `2000::/3`, in no refused
  // block), not that a host lives there: some are unallocated or returned space.
  it.each([
    ["2000::1", "first address of 2000::/3"],
    ["3ffe:ffff:ffff:ffff:ffff:ffff:ffff:ffff", "last address before documentation 3fff::/20"],
    ["3fff:1000::1", "first address after documentation 3fff::/20"],
    ["3fff:ffff::1", "last /32 of 2000::/3"],
    ["2001:1::1", "just above Teredo 2001::/32 (a public anycast address)"],
    ["2003::1", "just above 6to4 2002::/16"],
    ["2620:4f:8000::1", "AS112 delegation, deliberately allowed (public anycast)"],
  ])("allows %s by the shape of the rule (%s)", (address) => {
    expect(isGlobalUnicastAddress(address)).toBe(true);
  });

  it.each([
    ["::1", "IPv6 loopback"],
    ["::", "unspecified"],
    ["fe80::1", "link-local"],
    ["fc00::1", "unique local, start of fc00::/7"],
    ["fd12:3456:789a::1", "unique local, inside fd00::/8"],
    ["ff02::1", "multicast"],
    ["2001:db8::1", "documentation"],
    // The mapped block is refused in BOTH spellings. The hex forms were the
    // P1 gap: the URL parser canonicalizes `[::ffff:127.0.0.1]` to
    // `[::ffff:7f00:1]` before the guard ever sees the hostname, so a
    // dotted-only delegation never fired on a real request.
    ["::ffff:127.0.0.1", "IPv4-mapped loopback, dotted spelling"],
    ["::ffff:7f00:1", "IPv4-mapped loopback, hex spelling (the canonicalized form)"],
    ["::ffff:192.168.0.1", "IPv4-mapped private"],
    ["::ffff:a00:2", "IPv4-mapped RFC 1918 10.0.0.2, hex spelling"],
    ["::ffff:a9fe:a9fe", "IPv4-mapped cloud metadata 169.254.169.254, hex spelling"],
    ["::ffff:93.184.216.34", "IPv4-mapped global — the block is refused wholesale, not delegated"],
    ["64:ff9b::127.0.0.1", "NAT64 into loopback"],
    ["64:ff9b:1::a9fe:a9fe", "local-use NAT64 into the cloud metadata address"],
    ["2001:0:1234:abcd::1", "Teredo 2001::/32"],
    ["2001:2::123", "benchmarking 2001:2::/48"],
    ["100::", "discard-only"],
    // `::/96` (deprecated IPv4-compatible) embeds an IPv4 address the same way
    // the mapped block does; the URL parser canonicalizes the dotted spelling
    // to hex, so both are pinned.
    ["::127.0.0.1", "IPv4-compatible loopback, dotted spelling"],
    ["::7f00:1", "IPv4-compatible loopback, hex spelling (the canonicalized form)"],
    ["::a9fe:a9fe", "IPv4-compatible cloud metadata 169.254.169.254, hex spelling"],
    ["2002:7f00:1::1", "6to4 of 127.0.0.1"],
    ["2002:a9fe:a9fe::1", "6to4 of the cloud metadata address 169.254.169.254"],
    ["fec0::1", "deprecated site-local, start of fec0::/10"],
    ["feff::1", "site-local, inside the last /16 of fec0::/10 (pins the /10 width)"],
    // IPv4-translated `::ffff:0:0:0/96` (SIIT) is NOT the mapped block: the
    // `ffff` sits one group lower (`0:0:0:0:ffff:0:x:y`).
    ["::ffff:0:a00:1", "IPv4-translated (SIIT) 10.0.0.1"],
    ["::ffff:0:7f00:1", "IPv4-translated (SIIT) 127.0.0.1"],
    ["::ffff:0:ffff:ffff", "IPv4-translated (SIIT), last address of the block"],
    ["3fff::1", "documentation 3fff::/20 (RFC 9637)"],
    ["3fff:fff:ffff::1", "documentation 3fff::/20, inside the last /32 of the block"],
    ["5f00::1", "SRv6 SIDs 5f00::/16"],
    // Outside `2000::/3` nothing is global unicast, so these are refused even
    // though no special-purpose block lists them.
    ["::1:0:0:0", "reserved ::/8, one group above the SIIT block"],
    ["5f01::1", "reserved 4000::/3, just past SRv6 SIDs 5f00::/16"],
    ["1::1", "reserved ::/8"],
    ["1fff:ffff::1", "reserved 0000::/3, the last /32 before 2000::/3"],
    ["4000::1", "reserved 4000::/3, the first address after 2000::/3"],
    ["8000::1", "reserved 8000::/3"],
    ["e000::1", "reserved e000::/4"],
    ["fbff::1", "reserved f800::/6, just before unique local fc00::/7"],
  ])("refuses the IPv6 address %s (%s)", (address) => {
    expect(isGlobalUnicastAddress(address)).toBe(false);
  });

  it("refuses anything that is not an address", () => {
    expect(isGlobalUnicastAddress("example.com")).toBe(false);
    expect(isGlobalUnicastAddress("")).toBe(false);
    expect(isGlobalUnicastAddress("999.1.1.1")).toBe(false);
    expect(isGlobalUnicastAddress("fe80::1%eth0")).toBe(false);
    for (const malformed of [
      "093.184.216.34",
      "1.1.1.01",
      "2606:::1",
      "2606:1:2:3:4:5:6::7",
      ":2606:1:2:3:4:5:6:7",
      "2606:1:2:3:4:5:6:7:",
      "2606::1::2",
      "2606::093.184.216.34",
    ]) {
      expect(isGlobalUnicastAddress(malformed), malformed).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// createLinkFetchTransport — the literal short-circuit
// ---------------------------------------------------------------------------

describe("createLinkFetchTransport", () => {
  // Only literal inputs go through these — the short-circuit returns before
  // the resolver is touched, so nothing here performs I/O.

  it("resolves a literal IP to itself without touching the resolver", async () => {
    const transport = createLinkFetchTransport();
    await expect(transport.lookup("93.184.216.34")).resolves.toEqual(["93.184.216.34"]);
  });

  it("unwraps a bracketed IPv6 literal so the address guard judges the address", async () => {
    // `new URL("http://[2606:...]/").hostname` keeps the brackets; without
    // the unwrap, the literal misses `isIP` and dies in the resolver with
    // ENOTFOUND instead of ever being classified.
    const transport = createLinkFetchTransport();
    const address = "2606:2800:220:1:248:1893:25c8:1946";
    await expect(transport.lookup(`[${address}]`)).resolves.toEqual([address]);
    expect(isGlobalUnicastAddress(address)).toBe(true);
  });

  it("a bracketed loopback literal is classified and refused, not resolved", async () => {
    const transport = createLinkFetchTransport();
    const addresses = await transport.lookup("[::1]");
    expect(addresses.every((address) => isGlobalUnicastAddress(address))).toBe(false);
  });

  it("a bracketed mapped literal cannot smuggle a private IPv4 as a global IPv6", async () => {
    // The URL parser canonicalizes `[::ffff:127.0.0.1]` to the hex spelling,
    // so that is the form the lookup must survive: bracket-stripping is safe
    // only while `::ffff:0:0/96` stays in the refused table.
    const transport = createLinkFetchTransport();
    const addresses = await transport.lookup("[::ffff:7f00:1]");
    expect(addresses.every((address) => isGlobalUnicastAddress(address))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// guardedLinkFetch — scheme, address, redirect, size, time and type rules
// ---------------------------------------------------------------------------

/**
 * A transport that answers from a script: hostname → responses in order. The
 * lookup answers with a public IP unless a test says otherwise, so the guard's
 * address logic runs for real on every hop.
 */
function scriptableTransport(options: {
  addresses?: string[];
  responses?: (url: URL) => Response | undefined;
  hang?: boolean;
}): LinkFetchTransport & { requests: URL[] } {
  const requests: URL[] = [];
  return {
    requests,
    lookup: () => {
      if (options.addresses) return Promise.resolve(options.addresses);
      return Promise.reject(new Error("NXDOMAIN"));
    },
    fetch: (url, init) => {
      if (options.hang) {
        return new Promise<Response>((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }
      requests.push(url);
      const response = options.responses?.(url);
      if (!response) return Promise.reject(new Error("no scripted response"));
      return Promise.resolve(response);
    },
  };
}

// ---------------------------------------------------------------------------
// createConnectValidatedLookup — the rebinding backstop on the real wire
// ---------------------------------------------------------------------------

describe("createConnectValidatedLookup", () => {
  // The pre-flight `transport.lookup` check and this lookup see two
  // DIFFERENT resolver answers in a rebinding attack; only the second runs
  // on the address the socket actually opens. Pinning that second answer
  // against the real resolver would be network I/O, so the resolver is
  // injected — the range table it applies is the same one pinned above.

  const resolverFor = (addresses: string[]) => {
    const records: LookupAddress[] = addresses.map((address) => ({
      address,
      family: address.includes(":") ? 6 : 4,
    }));
    return () => Promise.resolve(records);
  };

  const invoke = (lookup: ReturnType<typeof createConnectValidatedLookup>) =>
    new Promise<{ err: NodeJS.ErrnoException | null; result: string | LookupAddress[] }>(
      (resolve) => {
        lookup("example.com", { all: true }, (err, address) => resolve({ err, result: address }));
      },
    );

  it("passes the addresses through when every one is global unicast", async () => {
    const lookup = createConnectValidatedLookup(resolverFor(["93.184.216.34"]));
    const { err, result } = await invoke(lookup);
    expect(err).toBeNull();
    expect(result).toEqual([{ address: "93.184.216.34", family: 4 }]);
  });

  it("refuses the rebinding answer: a private address among the candidates fails the connect", async () => {
    const lookup = createConnectValidatedLookup(resolverFor(["93.184.216.34", "169.254.169.254"]));
    const { err } = await invoke(lookup);
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toContain("connect-time refusal");
  });

  it("refuses when the re-resolution is entirely private — loopback cannot be reached by name either", async () => {
    const lookup = createConnectValidatedLookup(resolverFor(["127.0.0.1"]));
    const { err } = await invoke(lookup);
    expect(err).toBeInstanceOf(Error);
  });

  it("a resolver failure is an error the connect treats as dead, never a silent pass", async () => {
    const lookup = createConnectValidatedLookup(() => Promise.reject(new Error("NXDOMAIN")));
    const { err } = await invoke(lookup);
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toContain("connect-time resolution failed");
  });
});

const GLOBAL = ["93.184.216.34"];

describe("guardedLinkFetch", () => {
  it("refuses non-http(s) schemes before any request is made", async () => {
    const transport = scriptableTransport({ addresses: GLOBAL });
    const result = await guardedLinkFetch(new URL("file:///etc/passwd"), {
      transport,
      maxBytes: 1024,
      acceptContentType: () => true,
    });
    expect(result).toEqual({ ok: false, reason: "scheme" });
    expect(transport.requests).toHaveLength(0);
  });

  it("refuses a hostname that resolves to a private address", async () => {
    const transport = scriptableTransport({ addresses: ["10.0.0.8"] });
    const result = await guardedLinkFetch(new URL("https://localtest.me/probe"), {
      transport,
      maxBytes: 1024,
      acceptContentType: () => true,
    });
    expect(result).toEqual({ ok: false, reason: "address" });
    expect(transport.requests).toHaveLength(0);
  });

  it("refuses when any one resolved address is private", async () => {
    const transport = scriptableTransport({ addresses: ["93.184.216.34", "127.0.0.1"] });
    const result = await guardedLinkFetch(new URL("https://rebind.example/x"), {
      transport,
      maxBytes: 1024,
      acceptContentType: () => true,
    });
    expect(result).toEqual({ ok: false, reason: "address" });
  });

  it("refuses a hostname that does not resolve", async () => {
    const transport = scriptableTransport({ addresses: undefined });
    const result = await guardedLinkFetch(new URL("https://nx.example.invalid/"), {
      transport,
      maxBytes: 1024,
      acceptContentType: () => true,
    });
    expect(result).toEqual({ ok: false, reason: "address" });
  });

  it("tells our own service failing apart from a refused target, at lookup, fetch and a redirect hop", async () => {
    const unavailable = () => Promise.reject(new LinkServiceUnavailableError());
    const options = { maxBytes: 1024, acceptContentType: () => true };
    const target = new URL("https://example.com/start");
    const base = scriptableTransport({ addresses: GLOBAL });

    expect(
      await guardedLinkFetch(target, { ...options, transport: { ...base, lookup: unavailable } }),
    ).toEqual({ ok: false, reason: "unavailable" });
    expect(
      await guardedLinkFetch(target, { ...options, transport: { ...base, fetch: unavailable } }),
    ).toEqual({ ok: false, reason: "unavailable" });

    let lookups = 0;
    const hop = scriptableTransport({
      addresses: GLOBAL,
      responses: () => new Response(null, { status: 302, headers: { location: "/next" } }),
    });
    expect(
      await guardedLinkFetch(target, {
        ...options,
        transport: {
          ...hop,
          lookup: (hostname) => (++lookups === 1 ? hop.lookup(hostname) : unavailable()),
        },
      }),
    ).toEqual({ ok: false, reason: "unavailable" });

    // An ordinary lookup failure is still a bad name, and a refused address never retries.
    const failing = () => Promise.reject(new Error("ENOTFOUND"));
    expect(
      await guardedLinkFetch(target, { ...options, transport: { ...base, lookup: failing } }),
    ).toEqual({ ok: false, reason: "address" });
    const priv = scriptableTransport({ addresses: ["10.0.0.8"] });
    expect(await guardedLinkFetch(target, { ...options, transport: priv })).toEqual({
      ok: false,
      reason: "address",
    });
  });

  it.each(["https://example.com:8080/x", "http://example.com:8443/x"])(
    "refuses the non-standard port of %s before any request is made",
    async (target) => {
      const transport = scriptableTransport({ addresses: GLOBAL });
      const result = await guardedLinkFetch(new URL(target), {
        transport,
        maxBytes: 1024,
        acceptContentType: () => true,
      });
      expect(result).toEqual({ ok: false, reason: "port" });
      expect(transport.requests).toHaveLength(0);
    },
  );

  it.each(["malformed redirect", "body stream error"])(
    "degrades %s to a network refusal",
    async (failure) => {
      const transport = scriptableTransport({
        addresses: GLOBAL,
        responses: () =>
          failure === "malformed redirect"
            ? new Response(null, { status: 302, headers: { location: "http://[invalid/" } })
            : new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(new Uint8Array([65]));
                  },
                  pull(controller) {
                    controller.error(new Error("connection reset"));
                  },
                }),
                { headers: { "content-type": "text/html" } },
              ),
      });
      await expect(
        guardedLinkFetch(new URL("https://example.com/"), {
          transport,
          maxBytes: 1024,
          acceptContentType: () => true,
        }),
      ).resolves.toEqual({ ok: false, reason: "network" });
    },
  );

  it("refuses a redirect whose target is a non-standard port", async () => {
    const transport = scriptableTransport({
      addresses: GLOBAL,
      responses: (url) =>
        url.pathname === "/start"
          ? new Response(null, {
              status: 302,
              headers: { location: "https://example.com:8443/hop" },
            })
          : undefined,
    });

    const result = await guardedLinkFetch(new URL("https://example.com/start"), {
      transport,
      maxBytes: 1024,
      acceptContentType: () => true,
    });

    expect(result).toEqual({ ok: false, reason: "port" });
    expect(transport.requests.map((url) => url.pathname)).toEqual(["/start"]);
  });

  it("follows a bounded redirect and re-checks the target of every hop", async () => {
    const transport = scriptableTransport({
      addresses: GLOBAL,
      responses: (url) => {
        if (url.pathname === "/hop1")
          return new Response(null, { status: 302, headers: { location: "/hop2" } });
        if (url.pathname === "/hop2")
          return new Response("<html></html>", { headers: { "content-type": "text/html" } });
        return undefined;
      },
    });

    const result = await guardedLinkFetch(new URL("https://example.com/hop1"), {
      transport,
      maxBytes: 1024,
      acceptContentType: () => true,
    });

    expect(result).toMatchObject({ ok: true, finalUrl: new URL("https://example.com/hop2") });
    expect(transport.requests.map((url) => url.pathname)).toEqual(["/hop1", "/hop2"]);
  });

  it("refuses a redirect whose target is a private address", async () => {
    // The first hop resolves globally; the redirect target resolves to the
    // link-local metadata address. The guard must refuse at the hop, before
    // any request to it.
    let lookupCount = 0;
    const transport: LinkFetchTransport & { requests: URL[] } = {
      requests: [],
      lookup: () => {
        lookupCount += 1;
        return Promise.resolve(lookupCount === 1 ? GLOBAL : ["169.254.169.254"]);
      },
      fetch: (url) => {
        transport.requests.push(url);
        if (url.pathname === "/start") {
          return Promise.resolve(
            new Response(null, {
              status: 301,
              headers: { location: "http://169.254.169.254/latest/meta-data" },
            }),
          );
        }
        return Promise.reject(new Error("must not be reached"));
      },
    };

    const result = await guardedLinkFetch(new URL("https://example.com/start"), {
      transport,
      maxBytes: 1024,
      acceptContentType: () => true,
    });

    expect(result).toEqual({ ok: false, reason: "address" });
    expect(transport.requests).toHaveLength(1);
  });

  it("refuses a redirect to a non-http scheme", async () => {
    const transport = scriptableTransport({
      addresses: GLOBAL,
      responses: (url) =>
        url.pathname === "/start"
          ? new Response(null, { status: 302, headers: { location: "file:///etc/passwd" } })
          : undefined,
    });

    const result = await guardedLinkFetch(new URL("https://example.com/start"), {
      transport,
      maxBytes: 1024,
      acceptContentType: () => true,
    });

    expect(result).toEqual({ ok: false, reason: "scheme" });
  });

  it("refuses a redirect chain longer than the bound", async () => {
    const transport = scriptableTransport({
      addresses: GLOBAL,
      responses: (url) => {
        const hop = Number(url.pathname.slice(1));
        return new Response(null, { status: 302, headers: { location: `/${hop + 1}` } });
      },
    });

    const result = await guardedLinkFetch(new URL("https://example.com/1"), {
      transport,
      maxBytes: 1024,
      acceptContentType: () => true,
    });

    expect(result).toEqual({ ok: false, reason: "redirects" });
    // 1 original request + at most LINK_CARD_MAX_REDIRECTS followed.
    expect(transport.requests).toHaveLength(5);
  });

  it("refuses a body larger than the cap without reading it to the end", async () => {
    const transport = scriptableTransport({
      addresses: GLOBAL,
      responses: () => new Response("x".repeat(2048), { headers: { "content-type": "text/html" } }),
    });

    const result = await guardedLinkFetch(new URL("https://example.com/big"), {
      transport,
      maxBytes: 512,
      acceptContentType: () => true,
    });

    expect(result).toEqual({ ok: false, reason: "oversized" });
  });

  it("refuses a target that does not answer in time", async () => {
    const transport = scriptableTransport({ addresses: GLOBAL, hang: true });

    const result = await guardedLinkFetch(new URL("https://slow.example/"), {
      transport,
      timeoutMs: 50,
      maxBytes: 1024,
      acceptContentType: () => true,
    });

    expect(result).toEqual({ ok: false, reason: "timeout" });
  });

  it("includes DNS in the deadline and never fetches after a late lookup", async () => {
    let requests = 0;
    let releaseLookup: () => void = () => undefined;
    const lookupGate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    let lookupDone: () => void = () => undefined;
    const lookupFinished = new Promise<void>((resolve) => {
      lookupDone = resolve;
    });
    const pending = guardedLinkFetch(new URL("https://slow.example/"), {
      transport: {
        async lookup() {
          await lookupGate;
          lookupDone();
          return GLOBAL;
        },
        fetch() {
          requests += 1;
          return Promise.resolve(
            new Response("late", { headers: { "content-type": "text/html" } }),
          );
        },
      },
      timeoutMs: 20,
      maxBytes: 1024,
      acceptContentType: () => true,
    });
    const result = await Promise.race([pending, delay(1_000, "deadline missed")]);
    expect(result).toEqual({ ok: false, reason: "timeout" });
    releaseLookup();
    await lookupFinished;
    await delay(0);
    expect(requests).toBe(0);
  });

  it.each([
    { status: 302, headers: { location: "http://127.0.0.1/" }, reason: "address" },
    { status: 302, headers: {}, reason: "network" },
    { status: 404, headers: {}, reason: "status" },
    { status: 200, headers: { "content-type": "application/json" }, reason: "contentType" },
  ])("cancels the unconsumed response on $reason refusal", async ({ status, headers, reason }) => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const result = await guardedLinkFetch(new URL("https://example.com/"), {
      transport: {
        lookup: (host) => Promise.resolve(host === "127.0.0.1" ? [host] : GLOBAL),
        fetch: () => Promise.resolve(new Response(body, { status, headers })),
      },
      maxBytes: 1024,
      acceptContentType: (type) => type === "text/html",
    });
    expect(result).toEqual({ ok: false, reason });
    expect(cancelled).toBe(true);
  });

  it("cancels a response that arrives after the fetch deadline", async () => {
    let releaseFetch: () => void = () => undefined;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let markCancelled: () => void = () => undefined;
    const cancelled = new Promise<void>((resolve) => {
      markCancelled = resolve;
    });
    const result = await guardedLinkFetch(new URL("https://example.com/"), {
      transport: {
        lookup: () => Promise.resolve(GLOBAL),
        async fetch() {
          await fetchGate;
          return new Response(
            new ReadableStream<Uint8Array>(
              {
                cancel() {
                  markCancelled();
                },
              },
              { highWaterMark: 0 },
            ),
          );
        },
      },
      timeoutMs: 20,
      maxBytes: 1024,
      acceptContentType: () => true,
    });
    expect(result).toEqual({ ok: false, reason: "timeout" });
    releaseFetch();
    await cancelled;
  });

  it("refuses a non-HTML content type before reading the body", async () => {
    const transport = scriptableTransport({
      addresses: GLOBAL,
      responses: () => new Response("{}", { headers: { "content-type": "application/json" } }),
    });

    const result = await guardedLinkFetch(new URL("https://example.com/api"), {
      transport,
      maxBytes: 1024,
      acceptContentType: (contentType) => contentType === "text/html",
    });

    expect(result).toEqual({ ok: false, reason: "contentType" });
  });

  it("refuses a non-2xx final status", async () => {
    const transport = scriptableTransport({
      addresses: GLOBAL,
      responses: () =>
        new Response("gone", { status: 404, headers: { "content-type": "text/html" } }),
    });

    const result = await guardedLinkFetch(new URL("https://example.com/missing"), {
      transport,
      maxBytes: 1024,
      acceptContentType: () => true,
    });

    expect(result).toEqual({ ok: false, reason: "status" });
  });

  it("returns the bytes, the normalized content type, its charset and the final URL on success", async () => {
    const transport = scriptableTransport({
      addresses: GLOBAL,
      responses: () =>
        new Response("<html>ok</html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    });

    const result = await guardedLinkFetch(new URL("https://example.com/page"), {
      transport,
      maxBytes: 1024,
      acceptContentType: () => true,
    });

    expect(result).toMatchObject({
      ok: true,
      contentType: "text/html",
      charset: "utf-8",
      finalUrl: new URL("https://example.com/page"),
    });
    expect(result.ok && new TextDecoder().decode(result.bytes)).toBe("<html>ok</html>");
  });
});

// ---------------------------------------------------------------------------
// decodeHtml
// ---------------------------------------------------------------------------

describe("decodeHtml", () => {
  it.each([
    ["the HTTP header", "ISO-8859-1", `<title>Café</title>`],
    ["a <meta charset>", undefined, `<meta charset="windows-1252"><title>Café</title>`],
    [
      "a <meta http-equiv>",
      undefined,
      `<META content='text/html; charset=iso-8859-1' http-equiv=Content-Type>Café`,
    ],
    ["a <meta> when the header's name is unknown", "utf8mb4", `<meta charset=latin1>Café`],
  ])("reads a page in the charset declared by %s", (_source, httpCharset, html) => {
    // One byte per letter: the é is not valid UTF-8, so the card used to keep a "\ufffd" for a week.
    expect(decodeHtml(Buffer.from(html, "latin1"), httpCharset)).toBe(html);
  });

  it.each([
    ["no charset is declared", undefined, `<title>Café</title>`],
    ["no known charset is declared", "none", `<meta charset="no-such-charset">Café`],
    // The tag could not have been read as text if the page really were UTF-16.
    ["a readable <meta> claims UTF-16", undefined, `<meta charset="utf-16">Café`],
  ])("reads a page as UTF-8 when %s", (_case, httpCharset, html) => {
    expect(decodeHtml(Buffer.from(html, "utf8"), httpCharset)).toBe(html);
  });

  it("trusts a UTF-8 byte-order mark over the declared charset, as a browser does", () => {
    expect(decodeHtml(Buffer.from("\ufeffCafé", "utf8"), "iso-8859-1")).toBe("Café");
  });
});

// ---------------------------------------------------------------------------
// parseOpenGraphMetadata
// ---------------------------------------------------------------------------

describe("parseOpenGraphMetadata", () => {
  const base = new URL("https://example.com/articles/1");

  it("extracts the Open Graph fields, resolving a relative image against the page", () => {
    const html = `
      <html><head>
        <meta charset="utf-8">
        <meta property="og:site_name" content="Example Weekly">
        <meta property="og:title" content="A &amp; very good &#39;article&#39;">
        <meta property="og:description" content="What it is about">
        <meta property="og:image" content="/images/cover.jpg">
      </head><body></body></html>`;

    expect(parseOpenGraphMetadata(html, base)).toEqual({
      title: "A & very good 'article'",
      description: "What it is about",
      imageUrl: "https://example.com/images/cover.jpg",
      siteName: "Example Weekly",
    });
  });

  it("falls back to Twitter Card names field by field", () => {
    const html = `
      <meta name="twitter:title" content="Twitter only title">
      <meta property="og:description" content="OG wins where present">
      <meta name="twitter:image:src" content="https://cdn.example/t.png">`;

    expect(parseOpenGraphMetadata(html, base)).toEqual({
      title: "Twitter only title",
      description: "OG wins where present",
      imageUrl: "https://cdn.example/t.png",
      siteName: null,
    });
  });

  it("reads attributes in any order and quote style", () => {
    const html = `<meta content='Single quotes first' property=og:title>`;
    expect(parseOpenGraphMetadata(html, base)?.title).toBe("Single quotes first");
  });

  it("returns null when there is no title — the no-payload case", () => {
    const html = `<meta property="og:description" content="description alone is not a card">
      <title>A document title is not Open Graph either</title>`;
    expect(parseOpenGraphMetadata(html, base)).toBeNull();
  });

  it("drops an image URL that resolves to a non-http scheme and truncates overlong text", () => {
    const html = `
      <meta property="og:title" content="${"t".repeat(400)}">
      <meta property="og:description" content="${"d".repeat(600)}">
      <meta property="og:site_name" content="${"s".repeat(4000)}">
      <meta property="og:image" content="javascript:alert(1)">`;

    const metadata = parseOpenGraphMetadata(html, base);
    expect(metadata).not.toBeNull();
    expect(metadata!.title.length).toBe(300);
    expect(metadata!.description?.length).toBe(500);
    // The site name is shipped to every viewer like the title and
    // description, so a page cannot use it to store half a megabyte.
    expect(metadata!.siteName?.length).toBe(300);
    expect(metadata!.siteName?.endsWith("…")).toBe(true);
    expect(metadata!.imageUrl).toBeNull();
  });

  it("never cuts an emoji in half at the limit", () => {
    // The cut falls after unit 299, between the two halves of the emoji.
    const html = `<meta property="og:title" content="${"t".repeat(298)}😀tail">`;
    expect(parseOpenGraphMetadata(html, base)?.title).toBe(`${"t".repeat(298)}…`);
  });

  const card = `<meta property="og:title" content="Still read">`;
  const pageOf = (start: string, filler: string, end = "") =>
    start.padEnd(LINK_CARD_HTML_MAX_BYTES - end.length, filler) + end;

  // An expression that rescans the page from every tag or letter spent 100 seconds or more on one of these.
  it.each([
    ["tags that never close", pageOf(card, "<meta ")],
    ["one endless attribute name", pageOf(`${card}<meta `, "a", ">")],
    ["quotes that never close", pageOf(`${card}<meta `, `a="b='`, ">")],
    ["endless spaces after charset=", pageOf(`${card}<meta charset=`, " ", ">")],
  ])("reads a page at the size cap made of %s without stalling", (_filler, html) => {
    const bytes = Buffer.from(html);
    expect(bytes).toHaveLength(LINK_CARD_HTML_MAX_BYTES);

    // CPU time in microseconds: a busy machine stretches the clock, and this must not flake there.
    const before = process.cpuUsage();
    const metadata = parseOpenGraphMetadata(decodeHtml(bytes, undefined), base);
    const { user, system } = process.cpuUsage(before);

    expect(metadata?.title).toBe("Still read");
    expect(user + system).toBeLessThan(1_000_000);
  });
});

it("drops NUL from preview text, written directly or as an entity", () => {
  for (const nul of ["\0", "&#0;", "&#x0;"]) {
    const text = `be${nul}fore`;
    const metadata = parseOpenGraphMetadata(
      `<meta property="og:title" content="${text}"><meta property="og:description" content="${text}"><meta property="og:site_name" content="${text}">`,
      new URL("https://example.com/"),
    );
    expect(metadata).toMatchObject({ title: "before", description: "before", siteName: "before" });
  }
});
