/**
 * The outbound half of link preview cards (issue #260): everything between
 * "an author typed a URL" and "here is the Open Graph payload" — the SSRF
 * address guard, the bounded fetch, and the metadata parser.
 *
 * Pure with respect to this package's database and bucket: the only I/O is
 * the injected `LinkFetchTransport`, so every rule here is unit-testable with
 * a fake transport while production runs the real DNS resolver and `fetch`.
 * The database cache lives beside the procedure in `./link-card.ts`.
 *
 * Every refusal here is a *degrade to the plain link*, never an error the
 * post inherits: a dead URL, a timeout, an oversized or non-HTML target, or a
 * refused private address all leave the caller with "no card".
 */
import {
  LINK_CARD_DESCRIPTION_MAX_LENGTH,
  LINK_CARD_FETCH_TIMEOUT_MS,
  LINK_CARD_MAX_REDIRECTS,
  LINK_CARD_SITE_NAME_MAX_LENGTH,
  LINK_CARD_TITLE_MAX_LENGTH,
} from "./constants.js";

/**
 * The two operations the guard needs from the network. Injectable so tests
 * drive the real guard logic — scheme checks, address validation, redirect
 * re-checks, size and time caps — without reaching anything.
 *
 * `lookup` is separate from `fetch` on purpose: the guard resolves the
 * hostname itself and validates every address BEFORE the request is sent.
 * Delegating that to the HTTP client would validate nothing — a hostname is
 * not an address, and `localtest.me`-style names resolve straight to
 * loopback. That pre-flight is a fast, cacheable refusal, not the security
 * boundary: DNS answers can change between the check and the connect, so the
 * default transport's `fetch` re-validates every address at connect time
 * (see `createConnectValidatedLookup`) and the range table is what a socket
 * may open on, not merely what a hostname once resolved to.
 */
export interface LinkFetchTransport {
  /** Every address the hostname resolves to. Must throw when it does not resolve. */
  lookup(hostname: string, init?: { signal: AbortSignal }): Promise<string[]>;
  /** One request. Redirects are NEVER followed here — the guard re-checks each hop. */
  fetch(url: URL, init: { signal: AbortSignal }): Promise<Response>;
}

/**
 * Thrown by a transport when OUR link service, not the target, could not take
 * the request (busy, starting, unreachable). It is the only transport failure
 * that is retried soon; every other one is a refusal about the link itself.
 */
export class LinkServiceUnavailableError extends Error {
  constructor() {
    super("Link service unavailable.");
    this.name = "LinkServiceUnavailableError";
  }
}

// ---------------------------------------------------------------------------
// Address classification
// ---------------------------------------------------------------------------

/**
 * Refused IPv4 ranges, as `[first, last]` inclusive integer pairs. Everything
 * outside this table that parses as IPv4 is global unicast.
 *
 * Composed from the IANA special-purpose registry rather than a blocklist of
 * "the dangerous ones": loopback, RFC 1918 private, link-local (including the
 * cloud-metadata 169.254.169.254), CGNAT shared, benchmarking, the three
 * TEST-NETs, the reserved and multicast halves of the space, and the
 * this-network and assignment blocks. Refusing special-purpose ranges rather
 * than allowing "not private" is what makes the answer "non-global ⇒ no" for
 * what the registry lists today. IPv4 stays a deny-list because nearly the
 * whole space is global, so a special-purpose block the registry adds
 * tomorrow is allowed until it is listed here; IPv6 is an allow-list for the
 * opposite reason (see `GLOBAL_UNICAST_IPV6`).
 */
const REFUSED_IPV4_CIDRS = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
] as const;

// SAFETY: every entry above is a literal that parses; `ipv4ToLong` returning
// null there would mean the table itself is malformed, which the unit tests pin.
const REFUSED_IPV4_RANGES: ReadonlyArray<readonly [number, number]> = REFUSED_IPV4_CIDRS.map(
  (cidr) => {
    const [base, bitsText] = cidr.split("/");
    const bits = Number(bitsText);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    const first = ((ipv4ToLong(base) ?? 0) & mask) >>> 0;
    return [first, (first | (~mask >>> 0)) >>> 0] as const;
  },
);

function ipv4ToLong(address: string): number | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

/** An IPv6 address as one 128-bit BigInt, or `null` when it does not parse. */
function parseIpv6(address: string): bigint | null {
  let normalized = address;

  // An embedded IPv4 tail (`::ffff:127.0.0.1`, `2001:db8::192.0.2.1`) becomes
  // its two hex groups so the rest of the parser is hex-only.
  const lastColon = normalized.lastIndexOf(":");
  const tail = normalized.slice(lastColon + 1);
  if (tail.includes(".")) {
    const tailValue = ipv4ToLong(tail);
    if (tailValue === null) return null;
    const high = (tailValue >>> 16).toString(16);
    const low = (tailValue & 0xffff).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const leftGroups =
    halves.length === 2 ? (halves[0] ? halves[0].split(":") : []) : normalized.split(":");
  const rightGroups = halves.length === 2 ? (halves[1] ? halves[1].split(":") : []) : [];
  const left = leftGroups;
  const right = rightGroups;

  const missing = 8 - left.length - right.length;
  if (halves.length === 2 ? missing <= 0 : missing !== 0) return null;

  let value = 0n;
  for (const group of [
    ...left,
    ...Array.from({ length: Math.max(missing, 0) }, () => "0"),
    ...right,
  ]) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    value = (value << 16n) | BigInt(Number.parseInt(group, 16));
  }
  return value;
}

/**
 * An inclusive BigInt pair for one IPv6 CIDR, from its canonical first
 * address. Written as a helper rather than hand-reduced literals so the table
 * below states "NAT64 is 64:ff9b::/96" and nothing has to be re-derived.
 */
function cidrRange(firstAddress: bigint, bits: number): readonly [bigint, bigint] {
  const hostBits = BigInt(128 - bits);
  return [firstAddress, firstAddress | ((1n << hostBits) - 1n)];
}

/**
 * IPv6 is an allow-list, unlike IPv4: IANA has allocated exactly one block for
 * global unicast, `2000::/3`, and everything outside it is reserved or
 * special-purpose (unspecified, loopback, IPv4-mapped, IPv4-compatible,
 * IPv4-translated, NAT64, discard-only, SRv6, unique local, link-local,
 * site-local, multicast, and all other unassigned space outside it). An address
 * outside `2000::/3` is refused without being listed, so a block the registry
 * adds tomorrow is refused by default — the answer stays "non-global ⇒ no".
 */
const GLOBAL_UNICAST_IPV6 = cidrRange(0x2000n << 112n, 3);

/**
 * The special-purpose blocks INSIDE `2000::/3`, refused on top of the allow
 * rule: Teredo, benchmarking, both documentation blocks (`2001:db8::/32`,
 * `3fff::/20`) and 6to4, which embeds an IPv4 address and is deprecated (a
 * relay could carry the connection to it). The rest of `2001::/23` (anycast
 * service addresses, AMT, ORCHID/ORCHIDv2, DETs) and the AS112 delegations
 * (`2001:4:112::/48`, `2620:4f:8000::/48`) stay allowed: each is public anycast
 * or unroutable identifiers, with no internal host behind it.
 */
const REFUSED_IPV6_RANGES: ReadonlyArray<readonly [bigint, bigint]> = [
  // Each literal is the CIDR's first address, written out: `2001::/32`,
  // `2001:2::/48`, … — the shift is the count of trailing zero groups,
  // not a derived constant, so a wrong table entry is visible as one.
  cidrRange(0x2001n << 112n, 32), // Teredo — tunnels through arbitrary peers
  cidrRange(0x20010002n << 96n, 48), // benchmarking
  cidrRange(0x20010db8n << 96n, 32), // documentation
  cidrRange(0x3fffn << 112n, 20), // documentation (RFC 9637), ends at 3fff:fff:ffff:…
  cidrRange(0x2002n << 112n, 16), // 6to4 — embeds an IPv4 address in bits 16-47, deprecated
];

/**
 * Whether `address` is a global unicast target this app is willing to fetch.
 *
 * IPv4 is judged by the deny-list above, IPv6 by the allow rule above
 * (`2000::/3` minus the listed blocks). IPv4-mapped IPv6 (`::ffff:a.b.c.d` and
 * its hex spelling `::ffff:aabb:ccdd`) is never unwrapped and judged as the
 * IPv4 it carries: the socket a mapped literal opens lands on that IPv4
 * address, and no legitimate target is published in that form, so it is
 * refused outright, in both spellings, for lying outside `2000::/3`. Anything
 * unparseable is refused (fail closed).
 */
export function isGlobalUnicastAddress(address: string): boolean {
  const ipv4 = ipv4ToLong(address);
  if (ipv4 !== null) {
    return !REFUSED_IPV4_RANGES.some(([first, last]) => ipv4 >= first && ipv4 <= last);
  }
  if (address.includes(":")) {
    const ipv6 = parseIpv6(address);
    if (ipv6 === null) return false;
    const [globalFirst, globalLast] = GLOBAL_UNICAST_IPV6;
    if (ipv6 < globalFirst || ipv6 > globalLast) return false;
    return !REFUSED_IPV6_RANGES.some(([first, last]) => ipv6 >= first && ipv6 <= last);
  }

  return false;
}

// ---------------------------------------------------------------------------
// The guarded fetch
// ---------------------------------------------------------------------------

/**
 * Why a guarded fetch refused. Coarse on purpose — every reason degrades to "no
 * card"; only `unavailable` (our own service) is retried soon instead of cached.
 */
export type GuardedFetchFailure =
  | "unavailable"
  | "scheme"
  | "port"
  | "address"
  | "redirects"
  | "timeout"
  | "oversized"
  | "contentType"
  | "status"
  | "network";

export interface GuardedFetchSuccess {
  ok: true;
  bytes: Uint8Array;
  /** The declared media type, parameters stripped, lowercased. */
  contentType: string;
  /** The `charset` parameter declared with it, as sent. */
  charset: string | undefined;
  /** The URL the bytes actually came from — after the followed redirects. */
  finalUrl: URL;
}

export type GuardedFetchResult = GuardedFetchSuccess | { ok: false; reason: GuardedFetchFailure };

/**
 * The only ports a card target may dial: the scheme's own, default or
 * explicit. An author-chosen URL (or a redirect it leads to) must not be able
 * to reach administrative services that happen to be reachable on the host —
 * a database, an internal status page, a Redis port speaking HTTP-ish enough
 * to answer. A public web page lives on 80 or 443; anything else is not a
 * card target.
 *
 * `URL` drops an explicitly stated default port, so `http://host:80/` arrives
 * here with `port === ""` and only the non-default spellings need comparing.
 */
function isAllowedPort(url: URL): boolean {
  if (url.protocol === "https:") return url.port === "" || url.port === "443";
  return url.port === "" || url.port === "80";
}

/**
 * Fetches `url` under the card's whole defence line:
 *
 * - only `http`/`https` — the same scheme rule the client's linkifier applies,
 *   so `javascript:`/`data:` targets never become an outbound request;
 * - only the scheme's own port (80 for http, 443 for https) — a host's
 *   non-web ports are not card targets;
 * - the hostname is resolved and EVERY resolved address must be global
 *   unicast, before any bytes are requested;
 * - redirects are followed manually, at most `LINK_CARD_MAX_REDIRECTS`, and
 *   every hop re-runs the scheme, port and address checks — a public first
 *   hop that redirects to `169.254.169.254` is refused at the hop, not
 *   discovered after the response body arrives;
 * - one wall-clock deadline covers every hop, enforced by racing the transport
 *   (an uncooperative transport cannot out-wait it);
 * - the body is streamed and cut off at `maxBytes`;
 * - the declared content type must satisfy `acceptContentType` before the
 *   body is read at all.
 */
export async function guardedLinkFetch(
  url: URL,
  options: {
    transport: LinkFetchTransport;
    maxBytes: number;
    /** Narrow the deadline; the default is the production ceiling. */
    timeoutMs?: number;
    acceptContentType: (contentType: string) => boolean;
  },
): Promise<GuardedFetchResult> {
  const deadline = Date.now() + (options.timeoutMs ?? LINK_CARD_FETCH_TIMEOUT_MS);

  let current = url;
  for (let hop = 0; hop <= LINK_CARD_MAX_REDIRECTS; hop += 1) {
    if (current.protocol !== "http:" && current.protocol !== "https:") {
      return { ok: false, reason: "scheme" };
    }

    if (current.hostname.length === 0) return { ok: false, reason: "address" };
    let response: Response | "timeout" | "address" | "port" | "scheme";
    try {
      response = await openGuardedLinkResponse(options.transport, current, deadline);
    } catch (error) {
      // Our own service failing is retried soon; any other refused/dropped/reset
      // connection is an ordinary dead target. The guard degrades to "no card";
      // a transport error must never surface as a procedure failure the post inherits.
      return {
        ok: false,
        reason: error instanceof LinkServiceUnavailableError ? "unavailable" : "network",
      };
    }
    if (
      response === "timeout" ||
      response === "address" ||
      response === "port" ||
      response === "scheme"
    )
      return { ok: false, reason: response };

    try {
      const location = response.headers.get("location");
      if (
        response.status === 301 ||
        response.status === 302 ||
        response.status === 303 ||
        response.status === 307 ||
        response.status === 308
      ) {
        if (!location) return { ok: false, reason: "network" };
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          return { ok: false, reason: "network" };
        }
        // The next iteration re-runs every check on `next` — scheme, port,
        // DNS, ranges — which is the entire point of following redirects
        // manually.
        if (hop === LINK_CARD_MAX_REDIRECTS) return { ok: false, reason: "redirects" };
        current = next;
        continue;
      }

      if (!response.ok) return { ok: false, reason: "status" };

      const declared = response.headers.get("content-type") ?? "";
      const contentType = normalizeContentType(declared);
      if (!options.acceptContentType(contentType)) return { ok: false, reason: "contentType" };

      const bytes = await readCappedLinkBody(response, options.maxBytes, deadline);
      if (bytes === "timeout") return { ok: false, reason: "timeout" };
      if (bytes === "oversized") return { ok: false, reason: "oversized" };
      if (bytes === "network") return { ok: false, reason: "network" };

      return {
        ok: true,
        bytes,
        contentType,
        charset: declaredCharset(declared),
        finalUrl: current,
      };
    } finally {
      // Redirects and status/type refusals must release their body too. Do not
      // await an uncooperative transport's cancellation beyond the deadline.
      if (response.body && !response.body.locked) response.body.cancel().catch(() => {});
    }
  }

  // Unreachable: the hop budget is checked before following a redirect.
  return { ok: false, reason: "redirects" };
}

function normalizeContentType(header: string): string {
  return (header.split(";")[0] ?? "").trim().toLowerCase();
}

/** The charset named by a Content-Type header or by `<meta>` tags. */
function declaredCharset(text: string): string | undefined {
  return /\bcharset\s*=\s*["']?([^\s"'/>;]+)/i.exec(text)?.[1];
}

export async function openGuardedLinkResponse(
  transport: LinkFetchTransport,
  url: URL,
  deadline: number,
): Promise<Response | "timeout" | "address" | "port" | "scheme"> {
  if (url.protocol !== "http:" && url.protocol !== "https:") return "scheme";
  const remaining = deadline - Date.now();
  if (remaining <= 0) return "timeout";

  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timeoutId = setTimeout(() => {
      // Resolve before aborting: the abort makes a cooperative transport
      // reject in the same tick, and whichever settles first wins the race
      // below. The deadline firing IS the answer — "network" is for failures
      // that happen on their own.
      resolve("timeout");
      controller.abort();
    }, remaining);
  });

  const fetchPromise = (async (): Promise<Response | "timeout" | "address" | "port"> => {
    // DNS is part of the same wall-clock budget, including every redirect hop.
    let addresses: string[];
    try {
      addresses = await transport.lookup(url.hostname, { signal: controller.signal });
    } catch (error) {
      // Only our own service failing is retryable; an unresolvable name is a refusal.
      if (error instanceof LinkServiceUnavailableError) throw error;
      return "address";
    }
    if (controller.signal.aborted) return "timeout";
    if (!addresses.length || !addresses.every(isGlobalUnicastAddress)) return "address";
    // Preserve address refusal before port refusal. Neither can open a socket.
    if (!isAllowedPort(url)) return "port";
    const response = await transport.fetch(url, { signal: controller.signal });
    if (controller.signal.aborted) {
      response.body?.cancel().catch(() => {});
      return "timeout";
    }
    return response;
  })();
  // A transport that loses the race can still reject afterwards (the socket
  // error the abort causes). The race never observes it; attach the no-op
  // catch so it cannot surface as an unhandled rejection either.
  fetchPromise.catch(() => {});

  try {
    return await Promise.race([fetchPromise, timeoutPromise]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

/**
 * Reads `response.body` up to `maxBytes`, racing every chunk against the
 * deadline. A body that drips one byte per tick is as refused as one that
 * never answers: the deadline is total, not per-read.
 */
export async function readCappedLinkBody(
  response: Response,
  maxBytes: number,
  deadline: number,
): Promise<Uint8Array | "timeout" | "oversized" | "network"> {
  if (response.body === null) return new Uint8Array(0);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return "timeout";

      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<"timeout">((resolve) => {
        timeoutId = setTimeout(() => resolve("timeout"), remaining);
      });
      const readPromise = reader.read();
      readPromise.catch(() => {});

      // Named through the reader's own return type rather than
      // `ReadableStreamReadResult`, which this package's tsconfig cannot
      // resolve — only the shape matters here.
      type Read = Awaited<ReturnType<typeof reader.read>>;
      let read: Read | "timeout";
      try {
        read = await Promise.race([readPromise, timeoutPromise]);
      } catch {
        return "network";
      } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
      }
      if (read === "timeout") return "timeout";

      if (read.done) break;
      // SAFETY: the reader's element type reads as `any` under this package's
      // tsconfig; the runtime check is the honest narrow. A stream that hands
      // out something other than bytes is a broken transport.
      if (!(read.value instanceof Uint8Array)) return "network";
      chunks.push(read.value);
      total += read.value.byteLength;
      if (total > maxBytes) return "oversized";
    }
  } finally {
    // Cancel releases the transport's resources on every early exit — a
    // refusal must not leave the connection draining in the background.
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Open Graph / Twitter Card parsing
// ---------------------------------------------------------------------------

/**
 * Every `<meta>` tag of a page. The page is cut after its last `>` so that each
 * `<meta` finds its end: one that never closes would be rescanned from every tag.
 */
function metaTags(html: string): string[] {
  return html.slice(0, html.lastIndexOf(">") + 1).match(/<meta\b[^>]*>/gi) ?? [];
}

function decoderFor(charset: string | undefined) {
  try {
    return charset === undefined ? undefined : new TextDecoder(charset);
  } catch {
    // A name no browser knows either: the page's next declaration decides.
    return undefined;
  }
}

/**
 * A page's text in its own charset, picked in a browser's order: a UTF-8
 * byte-order mark, the HTTP header, then `<meta>`. Anything else is read as UTF-8.
 */
export function decodeHtml(bytes: Uint8Array, httpCharset: string | undefined): string {
  const utf8 = new TextDecoder().decode(bytes);
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return utf8;

  // Markup is ASCII in every charset but UTF-16, so the tags can be read before the text.
  const tags = metaTags(utf8);
  for (const charset of [httpCharset, declaredCharset(tags.join(""))]) {
    const decoder = decoderFor(charset);
    if (!decoder || (tags.length > 0 && decoder.encoding.startsWith("utf-16"))) continue;
    return decoder.decode(bytes);
  }
  return utf8;
}

/** `name=value` in a tag. The lookbehind tries a name once, not again from each of its letters. */
const ATTRIBUTE = /(?<![\w:-])[\w:-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/g;

/** The card fields extracted from a target page. `title` present ⇒ a card exists. */
export interface OpenGraphMetadata {
  title: string;
  description: string | null;
  /** Absolute, or `null` when absent/unresolvable. Still guarded before fetching. */
  imageUrl: string | null;
  siteName: string | null;
}

/** `og:` first, Twitter Card names as the fallback, per field. */
function metaValue(tags: ReadonlyMap<string, string>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = tags.get(key);
    if (value !== undefined && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

/** Decodes the handful of entities metadata values actually carry. */
function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|\w+);/gi, (match, body: string) => {
    switch (body.toLowerCase()) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
      case "#39":
        return "'";
      case "nbsp":
        return "\u00a0";
      default: {
        const hex = /^#x([0-9a-f]+)$/i.exec(body);
        const decimal = /^#([0-9]+)$/.exec(body);
        if (hex || decimal) {
          const code = hex?.[1]
            ? Number.parseInt(hex[1], 16)
            : decimal?.[1]
              ? Number.parseInt(decimal[1], 10)
              : Number.NaN;
          if (Number.isNaN(code) || code > 0x10ffff) return match;
          return String.fromCodePoint(code);
        }
        return match;
      }
    }
  });
}

/**
 * Caps one stored card field, marking the cut with an ellipsis; an emoji the
 * limit would split is left out whole. Exported because the domain fallback in
 * `./link-card.ts` — the fetched page's hostname — is page-influenced text
 * stored beside these fields and must be bounded by the same rule.
 */
export function truncateCardField(value: string, max: number): string {
  // Page text is not the poster's to fix, so a NUL (which Postgres cannot store) is dropped.
  const text = value.replaceAll("\0", "");
  return text.length > max ? `${text.slice(0, max - 1).replace(/\p{Surrogate}$/u, "")}…` : text;
}

/**
 * Extracts the card metadata from fetched HTML.
 *
 * `<meta>` attributes are picked apart with a linear scan rather than a DOM
 * parser: the HTML is already capped at `LINK_CARD_HTML_MAX_BYTES`, meta
 * attributes may appear in any order and any quote style, and nothing else of
 * the document is interesting. The page is hostile input, so an expression here
 * must never rescan it: at that cap, one that did took minutes. Returns `null`
 * when no title is present — the "no Open Graph payload" case, which is a
 * non-card, not an error.
 */
export function parseOpenGraphMetadata(html: string, baseUrl: URL): OpenGraphMetadata | null {
  const tags = new Map<string, string>();
  for (const tag of metaTags(html)) {
    let key: string | undefined;
    let content: string | undefined;
    for (const attribute of tag.match(ATTRIBUTE) ?? []) {
      const separator = attribute.indexOf("=");
      if (separator === -1) continue;
      const name = attribute.slice(0, separator).trim().toLowerCase();
      const rawValue = attribute.slice(separator + 1).trim();
      const value =
        rawValue.startsWith('"') || rawValue.startsWith("'") ? rawValue.slice(1, -1) : rawValue;
      if ((name === "property" || name === "name") && key === undefined) key = value.toLowerCase();
      if (name === "content" && content === undefined) content = value;
    }
    if (key !== undefined && content !== undefined && !tags.has(key)) tags.set(key, content);
  }

  const rawTitle = metaValue(tags, ["og:title", "twitter:title"]);
  if (rawTitle === undefined) return null;

  const rawDescription = metaValue(tags, ["og:description", "twitter:description"]);
  const rawSiteName = metaValue(tags, ["og:site_name", "twitter:site"]);
  const rawImage = metaValue(tags, [
    "og:image",
    "og:image:url",
    "twitter:image",
    "twitter:image:src",
  ]);

  let imageUrl: string | null = null;
  if (rawImage !== undefined) {
    try {
      const resolved = new URL(decodeEntities(rawImage), baseUrl);
      if (resolved.protocol === "http:" || resolved.protocol === "https:") {
        imageUrl = resolved.toString();
      }
    } catch {
      imageUrl = null;
    }
  }

  return {
    title: truncateCardField(decodeEntities(rawTitle), LINK_CARD_TITLE_MAX_LENGTH),
    description:
      rawDescription === undefined
        ? null
        : truncateCardField(decodeEntities(rawDescription), LINK_CARD_DESCRIPTION_MAX_LENGTH),
    imageUrl,
    siteName:
      rawSiteName === undefined
        ? null
        : truncateCardField(decodeEntities(rawSiteName), LINK_CARD_SITE_NAME_MAX_LENGTH),
  };
}
