import { describe, expect, it } from "vitest";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  type AnyValidator,
} from "@tanstack/react-router";
import { parseSearch, stringifySearch } from "@/lib/search-params";
import { Route as AppealRoute } from "./appeal";
import { Route as DiscoverRoute } from "./discover";
import { Route as LoginRoute } from "./login";
import { Route as RegisterRoute } from "./register";
import { Route as ResetPasswordRoute } from "./reset-password";
import { Route as SearchRoute } from "./search";
import { Route as SettingsRoute } from "./settings.account";
import { Route as TwoFactorRoute } from "./two-factor";
import { Route as VerifyEmailRoute } from "./verify-email";

/**
 * What a page reads from its URL is decided by two halves together: the
 * router's `parseSearch` turns the query string into values, then the route's
 * own `validateSearch` narrows them. These tests run both — the app's codec
 * (the pair `main.tsx` passes to `createRouter`) and each route's real
 * `validateSearch` — on hrefs as they arrive from outside the app: an email
 * link, Better Auth's redirect, the Worker's sign-in gate, a pasted URL.
 *
 * Nothing renders. A `validateSearch` that throws fails the route's match, and
 * a failed match is what puts the router's error panel on screen instead of
 * the page, so `status: "success"` is the "the page renders" half of each
 * expectation. `search` is the match's search, which `useSearch()` returns.
 */

const rootRoute = createRootRoute();

/** A route at `path` that validates like the real one, minus its page and head. */
function routeAt(path: string, validateSearch: AnyValidator | undefined) {
  return createRoute({ getParentRoute: () => rootRoute, path, validateSearch });
}

const routeTree = rootRoute.addChildren([
  routeAt("/appeal", AppealRoute.options.validateSearch),
  routeAt("/discover", DiscoverRoute.options.validateSearch),
  routeAt("/login", LoginRoute.options.validateSearch),
  routeAt("/register", RegisterRoute.options.validateSearch),
  routeAt("/reset-password", ResetPasswordRoute.options.validateSearch),
  routeAt("/search", SearchRoute.options.validateSearch),
  routeAt("/settings/account", SettingsRoute.options.validateSearch),
  routeAt("/two-factor", TwoFactorRoute.options.validateSearch),
  routeAt("/verify-email", VerifyEmailRoute.options.validateSearch),
]);

function createTestRouter(href: string) {
  return createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [href] }),
    parseSearch,
    stringifySearch,
  });
}

/** Loads `href` as a first page load and reports what its route ended up with. */
async function load(href: string) {
  const router = createTestRouter(href);
  await router.load();
  const leaf = router.state.matches.at(-1);
  return { status: leaf?.status, search: leaf?.search };
}

// Twenty digits: past Number.MAX_SAFE_INTEGER, so a parse to a JS number
// rounds it (to 12345678901234567000) before any schema could see it.
const LONG_DIGIT_TOKEN = "12345678901234567890";

describe("identifier search params arrive as the text the link carried", () => {
  it("keeps a long all-digit token exactly, on both token routes", async () => {
    await expect(load(`/reset-password?token=${LONG_DIGIT_TOKEN}`)).resolves.toEqual({
      status: "success",
      search: { token: LONG_DIGIT_TOKEN },
    });
    await expect(load(`/appeal?token=${LONG_DIGIT_TOKEN}`)).resolves.toEqual({
      status: "success",
      search: { token: LONG_DIGIT_TOKEN },
    });
  });

  it.each([
    ["/appeal?postId=123", { postId: "123" }],
    ["/reset-password?error=true", { error: "true" }],
    ["/login?error=true", { error: "true" }],
    ["/verify-email?error=false", { error: "false" }],
    // Numeric and boolean destinations are text too; `sanitizeDestination`
    // then refuses them (no leading slash) and the page uses its default.
    ["/login?redirect=12345", { redirect: "12345" }],
    ["/register?redirect=true", { redirect: "true" }],
    ["/two-factor?redirect=12345", { redirect: "12345" }],
    ["/verify-email?redirect=0", { redirect: "0" }],
  ])("renders %s with its value read as text", async (href, search) => {
    await expect(load(href)).resolves.toEqual({ status: "success", search });
  });

  it("reads a repeated key's first value, the one postSignInDestination reads", async () => {
    // `postSignInDestination()` reads `redirect` with `URLSearchParams.get`,
    // which returns the first value; the router must not pick another one.
    await expect(load("/login?redirect=%2Fa&redirect=%2Fb")).resolves.toEqual({
      status: "success",
      search: { redirect: "/a" },
    });
  });
});

describe("search params the app writes read back unchanged", () => {
  it("writes a long all-digit token as itself and reads it back", async () => {
    const { href } = createTestRouter("/").buildLocation({
      to: "/reset-password",
      search: { token: LONG_DIGIT_TOKEN },
    });

    expect(href).toBe(`/reset-password?token=${LONG_DIGIT_TOKEN}`);
    await expect(load(href)).resolves.toEqual({
      status: "success",
      search: { token: LONG_DIGIT_TOKEN },
    });
  });

  it("carries a redirect with its own query string through the URL", async () => {
    // The shape the sign-in gate writes from `useLocation().href`.
    const { href } = createTestRouter("/").buildLocation({
      to: "/login",
      search: { redirect: "/search?q=2077&x=1" },
    });

    await expect(load(href)).resolves.toEqual({
      status: "success",
      search: { redirect: "/search?q=2077&x=1" },
    });
  });

  it("keeps text that is itself wrapped in double quotes", async () => {
    const { href } = createTestRouter("/").buildLocation({
      to: "/search",
      search: { q: '"elden ring"' },
    });

    await expect(load(href)).resolves.toEqual({
      status: "success",
      search: { q: '"elden ring"' },
    });
  });

  it("reads a link minted by the router's former JSON quoting as the text it carried", async () => {
    // TanStack Router's default serializer wrote text that would parse as
    // JSON in quotes, so a shared `?game=1942` hashtag link looks like this.
    await expect(load("/discover?game=%221942%22")).resolves.toEqual({
      status: "success",
      search: { game: "1942" },
    });
  });
});

describe("the settings tab", () => {
  it("reads a known tab, and treats anything else as no tab (Account)", async () => {
    await expect(load("/settings/account?tab=security")).resolves.toEqual({
      status: "success",
      search: { tab: "security" },
    });
    for (const href of [
      "/settings/account",
      "/settings/account?tab=bogus",
      "/settings/account?tab=",
      "/settings/account?tab=1",
    ]) {
      await expect(load(href)).resolves.toEqual({ status: "success", search: {} });
    }
  });

  it("reads the provider-link error as text", async () => {
    await expect(load("/settings/account?error=unable_to_link_account")).resolves.toEqual({
      status: "success",
      search: { error: "unable_to_link_account" },
    });
  });
});

describe("free-text search params", () => {
  it("reads a numeric or boolean-looking query as its text", async () => {
    await expect(load("/search?q=2077")).resolves.toEqual({
      status: "success",
      search: { q: "2077" },
    });
    await expect(load("/search?q=true")).resolves.toEqual({
      status: "success",
      search: { q: "true" },
    });
    await expect(load("/discover?q=2077&game=2048")).resolves.toEqual({
      status: "success",
      search: { q: "2077", game: "2048" },
    });
  });

  it("trims what was typed", async () => {
    await expect(load("/search?q=%20elden%20ring%20")).resolves.toEqual({
      status: "success",
      search: { q: "elden ring" },
    });
    await expect(load("/discover?q=%20zelda%20%20&game=halo")).resolves.toEqual({
      status: "success",
      search: { q: "zelda", game: "halo" },
    });
  });

  it("leaves an absent param absent", async () => {
    await expect(load("/search")).resolves.toEqual({ status: "success", search: {} });
    await expect(load("/discover")).resolves.toEqual({ status: "success", search: {} });
  });
});
