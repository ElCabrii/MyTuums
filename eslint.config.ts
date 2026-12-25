// The monorepo's single ESLint flat config — every package lints against
// this file via turbo's `lint` task. Type-aware rules are the point:
// `projectService` below plus the three promise rules that have caught
// real bugs in the server.
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";

// The modules the web app bundles from other packages; two blocks below guard them.
const browserSafeFiles = [
  "packages/api/src/{constants,badges,dimensions,post-image,post-image-validation,roles,rest/codes}.ts",
  "packages/auth/src/{rules,native}.ts",
];

/**
 * Monorepo-wide ESLint flat config: type-aware rules (one program per
 * tsconfig, discovered via projectService) plus the deliberate
 * promise-safety trio that fixed a floating-promise bug in the server.
 */
export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.turbo/**",
      // Generated Wrangler bundles and local state; Worker sources stay linted.
      "**/.wrangler/**",
      "apps/web/src/paraglide/**",
      "apps/branding/src/paraglide/**",
      // Orval output (pnpm --filter @my-tuums/web api:generate) — generator-owned.
      "apps/web/src/api/generated/**",
      "packages/db/drizzle/**",
      // openapi-generator output for the native clients (scripts/generate-native-clients.sh)
      "clients/**",
      "e2e/test-results/**",
      "e2e/playwright-report/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  // The react-hooks plugin's flat-config entrypoint, scoped to the two React
  // surfaces in the monorepo (the SPA and the branding site): the rules
  // misfire elsewhere — Playwright fixtures name their handoff callback `use`
  // (`async ({ browser }, use) => …`), which rules-of-hooks misreads as
  // React 19's `use` hook in a non-component (e2e/support/fixtures.ts).
  //
  // v7 still ships its configs in eslintrc shape (`plugins: ["react-hooks"]`
  // — a string array, which flat config rejects outright), so the rules are
  // taken verbatim from the entrypoint while the plugin itself is
  // registered in the object form flat config requires. No rule is added,
  // removed or has its severity changed here; the entrypoint remains the
  // single source of truth.
  {
    files: ["apps/web/**", "apps/branding/**"],
    plugins: { "react-hooks": reactHooks },
    rules: reactHooks.configs.flat.recommended.rules,
  },
  {
    languageOptions: {
      parserOptions: {
        // "Project service" — one program per tsconfig.json, discovered
        // automatically for every file under this monorepo. No explicit
        // `project` array needed (see typescript-eslint's monorepo docs).
        projectService: {
          // Config/build files that sit outside any tsconfig's `include`
          // (e.g. apps/web/tsconfig.json only includes "src") still get
          // linted with type information, using the nearest tsconfig as a
          // stand-in rather than being skipped or crashing the run.
          //
          // `eslint.config.ts` itself is NOT here: the root tsconfig.json
          // (node.json profile) includes it, so it joins the project
          // service like any source file. Before that tsconfig existed, the
          // stand-in could not resolve this file's imports — everything
          // read as `error` typed, and linting the config against itself
          // failed with no-unsafe-* errors on lines that were not actually
          // unsafe.
          allowDefaultProject: [
            // `apps/server/tsconfig.json` sets `rootDir: "src"`, so this one
            // cannot join its `include` the way the other vitest configs join
            // theirs. It is object literals only, so the weaker inferred
            // typing has nothing unsafe to trip over.
            "apps/server/vitest.config.ts",
          ],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // These three are the point of turning typed linting on at all: they
      // caught a real floating-promise bug in apps/server/src/index.ts, and
      // they are what stops it coming back unnoticed.
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/require-await": "error",
    },
  },
  // The browser-safe boundary (CONTEXT.md, "The browser-safe subpaths stay
  // dependency-free"): apps/web may take only these subpaths of the API and
  // auth packages, plus types from the API root and @my-tuums/observability. A value import of a package
  // root would bundle the router, the schema and Better Auth into the SPA.
  {
    files: ["apps/web/**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@my-tuums/api",
              allowTypeImports: true,
              message:
                "apps/web may import only types from the API root; use a browser-safe subpath for values.",
            },
            {
              name: "@my-tuums/auth",
              message: "apps/web may import only @my-tuums/auth/rules and @my-tuums/auth/native.",
            },
            {
              name: "@my-tuums/db",
              message: "apps/web must never import the database package.",
            },
            {
              name: "@my-tuums/gaming-contract",
              message:
                "apps/web reads gaming data through /api/v1, never the private RPC contract.",
            },
            {
              name: "@/components/ui/dialog",
              importNames: ["DialogContent"],
              message:
                "Import DialogContent from @/components/dialog-content: its close label is translated.",
            },
          ],
          patterns: [
            {
              // A regex, not a glob: `no-restricted-imports` matches globs with
              // gitignore semantics, and `@my-tuums/api/*` also matches the
              // `rest` directory, so `!@my-tuums/api/rest/codes` could never
              // re-include it. The lookahead names the same allowlist.
              regex:
                "^@my-tuums/api/(?!constants$|badges$|dimensions$|post-image$|roles$|rest/codes$).*",
              allowTypeImports: true,
              message: "apps/web may import only the browser-safe API subpaths.",
            },
            {
              group: ["@my-tuums/auth/*", "!@my-tuums/auth/rules", "!@my-tuums/auth/native"],
              message: "apps/web may import only @my-tuums/auth/rules and @my-tuums/auth/native.",
            },
            {
              group: ["@my-tuums/db/*"],
              message: "apps/web must never import the database package.",
            },
            {
              group: ["@my-tuums/gaming-contract/*"],
              message:
                "apps/web reads gaming data through /api/v1, never the private RPC contract.",
            },
          ],
        },
      ],
    },
  },
  // One value import of classic Zod adds 19 kB (gzip) to every first load.
  {
    files: ["apps/web/src/**/*.{ts,tsx}"],
    ignores: ["**/*.test.{ts,tsx}", "apps/web/src/{build,test}/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "ImportDeclaration[source.value='zod'][importKind!='type']",
          message: "Import from zod/mini in browser code.",
        },
      ],
    },
  },
  // The browser-safe modules themselves must not reach server code; the last
  // block keeps their relative imports within this list.
  {
    files: browserSafeFiles,
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@my-tuums/*",
                "drizzle-orm",
                "drizzle-orm/*",
                "better-auth",
                "better-auth/*",
                "node:*",
                "cloudflare:*",
              ],
              message: "Browser-safe modules must not import server, database or runtime packages.",
            },
          ],
        },
      ],
    },
  },
  // @my-tuums/observability is bundled by the web app and every Worker, and it
  // decides what may be logged, so it imports nothing but its own files.
  {
    files: ["packages/observability/src/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^(?!\\./[a-z-]+\\.js$|vitest$)",
              message: "packages/observability must stay dependency-free and browser-safe.",
            },
          ],
        },
      ],
    },
  },
  // The rest of packages/api/src/rest reaches the web as types only: schema.ts
  // brings classic Zod and contract.ts every route's schemas. Both keep the
  // package rule above, with one difference: `@my-tuums/auth/rules` is allowed
  // (account rules are browser-safe themselves), so the shared locale list
  // keeps its single definition. The server half of rest/ (middleware.ts,
  // server.ts) is deliberately not listed here and stays server-only.
  {
    files: ["packages/api/src/rest/{contract,schema}.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@my-tuums/*/**",
                "!@my-tuums/auth/rules",
                "drizzle-orm",
                "drizzle-orm/*",
                "better-auth",
                "better-auth/*",
                "node:*",
                "cloudflare:*",
              ],
              message: "Browser-safe modules must not import server, database or runtime packages.",
            },
            {
              regex: "^@my-tuums/[^/]+$",
              message: "Browser-safe modules must not import server, database or runtime packages.",
            },
          ],
        },
      ],
    },
  },
  // A sibling import is how Drizzle and every API contract once reached the
  // browser bundle, and the package rule above cannot see through one. The core
  // rule, so it adds to the package rules instead of replacing them.
  {
    files: [...browserSafeFiles, "packages/api/src/rest/schema.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^\\.{1,2}/(?!(codes|constants|dimensions|post-image-validation)\\.js$)",
              message:
                "The web app bundles this file: it may import only other browser-safe modules.",
            },
          ],
        },
      ],
    },
  },
);
