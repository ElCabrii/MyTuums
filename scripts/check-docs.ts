#!/usr/bin/env node
// Documentation checker for the agent-facing docs. Dependency-free on purpose:
// it imports only Node built-ins, `pnpm verify` and `pnpm verify:fast` both run
// it, and a doc check that needs its own dependency tree stops being run locally.
//
// Every check answers one question: "would an agent following this document be
// led somewhere that does not exist, or told something the code contradicts?"
// Parsing stays deliberately conservative — machine-readable markers
// (`<!-- docs:check=... -->`) instead of guessing at prose — so the checker
// stays maintainable as the prose changes.

import { readFileSync, readdirSync, statSync, lstatSync, readlinkSync, existsSync } from "node:fs";
import { join, resolve, posix } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const SELF = "scripts/check-docs.ts";

interface Failure {
  file: string;
  message: string;
  fix: string;
}

const failures: Failure[] = [];

/** Record one actionable failure: where it is, what is wrong, and what to do. */
function fail(file: string, message: string, fix: string): void {
  failures.push({ file, message, fix });
}

const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");
const exists = (rel: string): boolean => existsSync(join(ROOT, rel));

// --------------------------------------------------------------------------
// Expectations
// --------------------------------------------------------------------------

/** Documents that must exist, with the `##` headings each must carry. */
const REQUIRED_DOCS = {
  "README.md": [
    "Stack",
    "Prerequisites",
    "Setup",
    "Common commands",
    "Repository layout",
    "Documentation",
  ],
  "AGENTS.md": ["Workflow", "Repository guardrails", "Completion"],
  "CONTEXT.md": [
    "Repository",
    "Context routing",
    "Cross-cutting invariants",
    "Generated files",
    "Verification matrix",
    "Further reading",
  ],
  "SECURITY.md": ["Reporting", "Supported versions", "Scope"],
  "docs/architecture.md": [
    "Workspace ownership",
    "Development topology",
    "Production topology",
    "HTTP route order",
    "oRPC context",
    "Client state ownership",
    "Auth and sessions",
    "Media",
    "Moderation",
    "Schemas and migrations",
    "Test topology",
  ],
  "docs/product.md": [
    "Accounts and authentication",
    "Posts, replies, likes, follows",
    "Profiles and search",
    "Media",
    "Locale and theme",
    "Blocks",
    "Moderation",
    "Appeals",
    "Glossary",
  ],
  "docs/operations.md": [
    "Configuration",
    "Local development",
    "Cloudflare deployment",
    "Build-time and runtime configuration",
    "Worker artifacts",
    "Migrations",
    "Observability",
    "CI checks",
    "Maintenance",
  ],
  "docs/security.md": [
    "Trust boundaries",
    "Exposed surfaces",
    "Authentication and sessions",
    "Rate limiting",
    "Media",
    "Privacy projection",
    "Moderation authority",
    "Configuration and secrets",
    "Test and environment isolation",
  ],
  ".github/CONTEXT.md": [
    "Responsibility",
    "Start here",
    "Change map",
    "Invariants",
    "Verification",
  ],
  "apps/server/CONTEXT.md": [
    "Responsibility",
    "Start here",
    "Change map",
    "Invariants",
    "Verification",
  ],
  "apps/web/CONTEXT.md": [
    "Responsibility",
    "Start here",
    "Change map",
    "Invariants",
    "Verification",
  ],
  "packages/api/CONTEXT.md": [
    "Responsibility",
    "Start here",
    "Change map",
    "Invariants",
    "Verification",
  ],
  "packages/auth/CONTEXT.md": [
    "Responsibility",
    "Start here",
    "Change map",
    "Invariants",
    "Verification",
  ],
  "packages/db/CONTEXT.md": [
    "Responsibility",
    "Start here",
    "Change map",
    "Invariants",
    "Verification",
  ],
  "e2e/CONTEXT.md": ["Responsibility", "Start here", "Change map", "Invariants", "Verification"],
};

/** Documents deleted by the documentation rewrite. A live reference to one is a dead end. */
const REMOVED_DOCS = ["PRODUCT.md"];

/**
 * Generated artefacts. They are absent from a fresh clone (so link checking must
 * tolerate them) and no document may tell an agent to edit one by hand.
 * `drizzle-pg` is the live migrations (`pnpm db:generate` owns it; its
 * hand-written files are new migrations, never edits to an applied one);
 * `drizzle-d1` is frozen — only the copy tool still reads it, so nothing may
 * change it either.
 */
const GENERATED_PATHS = [
  "apps/web/src/routeTree.gen.ts",
  "apps/web/src/paraglide",
  "apps/branding/src/paraglide",
  "packages/db/src/schema/auth.ts",
  "packages/db/drizzle-d1",
  "packages/db/drizzle-pg",
  "pnpm-lock.yaml",
  // openapi-generator output for the native clients (scripts/generate-native-clients.sh)
  "clients",
];

/** Paths a document may legitimately mention although a fresh clone has no such file. */
const ABSENT_PATH_ALLOWLIST = new Set([
  ...GENERATED_PATHS,
  "apps/web/dist",
  "apps/web/node_modules",
  "e2e/.auth",
  "e2e/playwright-report",
  "lighthouse-reports",
]);

/** Root instructions are always loaded, so they carry a tight context budget. */
const ROOT_AGENTS_MAX_BYTES = 5000;

/** pnpm subcommands that are not workspace scripts. */
const PNPM_BUILTINS = new Set([
  "install",
  "add",
  "remove",
  "exec",
  "dlx",
  "run",
  "why",
  "update",
  "store",
  "list",
  "outdated",
  "approve-builds",
]);

// --------------------------------------------------------------------------
// File collection
// --------------------------------------------------------------------------

// Tool-owned and build-output trees. Their contents are generated or belong to
// separate working trees — a README the Paraglide compiler writes into
// `project.inlang/` is not this repository's documentation, and holding it to
// these rules just fails the build after an unrelated `pnpm build`.
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".claude",
  ".zcode",
  "dist",
  ".turbo",
  "paraglide",
  "project.inlang",
  "test-results",
  "playwright-report",
  ".auth",
  "clients",
]);

/** Every file under `dir`, skipping build output, dependencies and generated trees. */
function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const rel = dir ? posix.join(dir, entry.name) : entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(rel, out);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      out.push(rel);
    }
  }
  return out;
}

const allFiles = walk("");

// Symlinks are skipped: the root CLAUDE.md points at AGENTS.md, and following
// it would report each finding twice under two names.
const isSymlink = (rel: string): boolean => lstatSync(join(ROOT, rel)).isSymbolicLink();
const markdownFiles = allFiles.filter((f) => f.endsWith(".md") && !isSymlink(f));

const SCANNED_TEXT = /\.(md|ts|tsx|mjs|js|json|ya?ml)$/;
const scannedTextFiles = allFiles.filter(
  (f) => SCANNED_TEXT.test(f) && f !== SELF && !isSymlink(f),
);

// --------------------------------------------------------------------------
// 1. Required documents and headings
// --------------------------------------------------------------------------

for (const [doc, headings] of Object.entries(REQUIRED_DOCS)) {
  if (!exists(doc)) {
    fail(
      doc,
      "required document is missing",
      `create ${doc} with the headings ${headings.join(", ")}`,
    );
    continue;
  }
  const body = read(doc);
  const present = [...body.matchAll(/^#{2,4}\s+(.+?)\s*$/gm)].map((m) => m[1]);
  for (const heading of headings) {
    if (!present.some((h) => h.toLowerCase().includes(heading.toLowerCase()))) {
      fail(doc, `missing required heading "${heading}"`, `add a "## ${heading}" section to ${doc}`);
    }
  }
}

// Every top-level section of the architecture document must say where the
// authoritative code lives, or the document becomes an unverifiable retelling.
if (exists("docs/architecture.md")) {
  const body = read("docs/architecture.md");
  const sections = body.split(/^## /m).slice(1);
  for (const section of sections) {
    const title = section.split("\n", 1)[0].trim();
    if (title === "Further reading") continue;
    if (!/^\s*\*\*Source of truth:?\*\*/m.test(section)) {
      fail(
        "docs/architecture.md",
        `section "${title}" has no "Source of truth" line`,
        "add a `**Source of truth:** `path/to/file`` line naming the authoritative repository paths",
      );
    }
  }
}

// --------------------------------------------------------------------------
// 2. Relative Markdown links, and the anchors they point at
// --------------------------------------------------------------------------

const LINK = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

/**
 * Heading text with the inline markup GitHub strips before slugging: link and
 * image syntax collapse to their text, code spans and emphasis markers go.
 */
function headingText(raw: string): string {
  return raw
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[`*]/g, "")
    .trim();
}

/**
 * GitHub's heading anchor: lowercase, punctuation dropped, whitespace to
 * hyphens. Letters, digits, `_` and `-` survive — everything else does not.
 */
function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/g, "-");
}

/**
 * Every anchor a Markdown body defines, in GitHub's scheme. Fenced blocks are
 * skipped: a `# comment` inside a shell example is not a heading, and treating
 * it as one would invent anchors that GitHub never renders.
 *
 * Repeated headings get the `-1`, `-2`, … suffixes GitHub appends, with the
 * first occurrence keeping the bare slug.
 */
function anchorsFromMarkdown(body: string): Set<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  let fence: string | null = null;

  for (const line of body.split("\n")) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (marker) {
      const char = marker[1][0];
      if (fence === null) fence = char;
      else if (fence === char) fence = null;
      continue;
    }
    if (fence !== null) continue;

    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (!heading) continue;

    const slug = slugify(headingText(heading[2]));
    if (!slug) continue;

    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    anchors.add(count === 0 ? slug : `${slug}-${String(count)}`);
  }

  return anchors;
}

const anchorCache = new Map<string, Set<string>>();

/** `anchorsFromMarkdown` for a repository-relative Markdown file, memoised. */
function anchorsOf(rel: string): Set<string> {
  let anchors = anchorCache.get(rel);
  if (!anchors) {
    anchors = anchorsFromMarkdown(read(rel));
    anchorCache.set(rel, anchors);
  }
  return anchors;
}

/** The fragment as an anchor: percent-decoded when it decodes cleanly. */
function decodeFragment(fragment: string): string {
  try {
    return decodeURIComponent(fragment);
  } catch {
    return fragment;
  }
}

interface LinkDeps {
  fileExists: (rel: string) => boolean;
  anchorsFor: (rel: string) => Set<string>;
}

interface LinkProblem {
  message: string;
  fix: string;
}

/**
 * The verdict on one link: `null` when it is fine, otherwise the failure to
 * report. Pure — the filesystem arrives through `fileExists`/`anchorsFor` — so
 * the self-tests below can exercise every branch without touching disk.
 */
function linkProblem(
  doc: string,
  target: string,
  { fileExists, anchorsFor }: LinkDeps,
): LinkProblem | null {
  if (/^(https?:|mailto:)/.test(target)) return null;

  const hash = target.indexOf("#");
  const pathPart = hash === -1 ? target : target.slice(0, hash);
  const fragment = hash === -1 ? "" : decodeFragment(target.slice(hash + 1));

  // A bare `#fragment` points into the document it is written in.
  const targetDoc = pathPart ? posix.normalize(posix.join(posix.dirname(doc), pathPart)) : doc;

  if (pathPart && !fileExists(targetDoc)) {
    return {
      message: `broken relative link "${target}"`,
      fix: `point it at a file that exists (resolved to ${targetDoc})`,
    };
  }

  // Anchors only mean something in Markdown; anything else is opaque here.
  if (!fragment || !targetDoc.endsWith(".md")) return null;

  if (!anchorsFor(targetDoc).has(fragment)) {
    const where = pathPart ? targetDoc : "this document";
    return {
      message: `link "${target}" points at "#${fragment}", which is not a heading in ${where}`,
      fix: "use one of its headings, or fix the heading it should match",
    };
  }

  return null;
}

const liveLinkDeps = { fileExists: exists, anchorsFor: anchorsOf };

for (const doc of markdownFiles) {
  const body = read(doc);
  for (const match of body.matchAll(LINK)) {
    const problem = linkProblem(doc, match[1], liveLinkDeps);
    if (problem) fail(doc, problem.message, problem.fix);
  }
}

// --------------------------------------------------------------------------
// 3. Repository paths cited in inline code
// --------------------------------------------------------------------------

const CODE_SPAN = /`([^`\n]+)`/g;
const REPOSITORY_PATH = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._*-]+)+\/?$/;
const TOP_LEVEL_DIRS = new Set(["apps", "packages", "e2e", "docs", "scripts", ".github"]);

/**
 * A code span that looks like it names a file in this repository, or null.
 * Glob segments are dropped down to the deepest directory that can be checked:
 * `src/paraglide/**` and `.auth/*.json` become `src/paraglide` and `.auth`.
 */
function candidatePath(span: string): string | null {
  if (!REPOSITORY_PATH.test(span)) return null;
  const segments = span.replace(/\/$/, "").split("/");
  while (segments.length > 1 && segments[segments.length - 1].includes("*")) segments.pop();
  const cleaned = segments.join("/");
  if (cleaned.includes("*")) return null;
  const first = segments[0];
  const last = segments[segments.length - 1];
  if (segments.length < 2) return null;
  if (!TOP_LEVEL_DIRS.has(first) && !/\.[A-Za-z0-9]+$/.test(last)) return null;
  return cleaned;
}

for (const doc of markdownFiles) {
  const body = read(doc);
  for (const match of body.matchAll(CODE_SPAN)) {
    const cleaned = candidatePath(match[1]);
    if (!cleaned) continue;
    const fromDoc = posix.normalize(posix.join(posix.dirname(doc), cleaned));
    if (ABSENT_PATH_ALLOWLIST.has(cleaned) || ABSENT_PATH_ALLOWLIST.has(fromDoc)) continue;
    if (exists(cleaned) || exists(fromDoc)) continue;
    fail(
      doc,
      `code span \`${match[1]}\` names a path that does not exist`,
      "correct the path or drop the backticks",
    );
  }
}

// --------------------------------------------------------------------------
// 4. Documented pnpm scripts exist in the manifests they belong to
// --------------------------------------------------------------------------

const manifestScripts = new Map<string, string[]>();
for (const file of allFiles.filter((f) => f.endsWith("package.json"))) {
  try {
    // SAFETY: `file` is a workspace package.json selected above; this checker
    // consumes only the standard optional name and scripts manifest fields.
    const manifest = JSON.parse(read(file)) as { name?: string; scripts?: Record<string, string> };
    if (manifest.name) manifestScripts.set(manifest.name, Object.keys(manifest.scripts ?? {}));
  } catch {
    fail(file, "package.json is not valid JSON", "fix the manifest");
  }
}
const rootScripts = Object.keys(
  // SAFETY: The repository root package.json is pnpm's manifest; this checker
  // consumes only its standard optional scripts field.
  (JSON.parse(read("package.json")) as { scripts?: Record<string, string> }).scripts ?? {},
);

const FILTERED = /pnpm\s+--filter\s+(@?[\w/@.-]+)\s+([\w:-]+)/g;
const ROOT_SCRIPT = /pnpm\s+(?!--)([a-z][\w-]*(?::[\w-]+)*)/g;
const FENCE = /```[^\n]*\n([\s\S]*?)```/g;

/**
 * Only the command text of a document: fenced blocks and inline code spans.
 * Prose says things like "pnpm 10 + Turborepo", which is not a script call.
 */
function commandText(body: string): string {
  const parts: string[] = [];
  for (const match of body.matchAll(FENCE)) parts.push(match[1]);
  for (const match of body.replace(FENCE, "").matchAll(CODE_SPAN)) parts.push(match[1]);
  return parts.join("\n");
}

for (const doc of markdownFiles) {
  const body = commandText(read(doc));
  for (const match of body.matchAll(FILTERED)) {
    const [, pkg, script] = match;
    if (PNPM_BUILTINS.has(script)) continue;
    const scripts = manifestScripts.get(pkg);
    if (!scripts) {
      fail(
        doc,
        `documents \`pnpm --filter ${pkg} ${script}\` but no workspace package is named ${pkg}`,
        "use the package's real name",
      );
      continue;
    }
    if (!scripts.includes(script)) {
      fail(
        doc,
        `documents \`pnpm --filter ${pkg} ${script}\` but that package has no "${script}" script`,
        `add the script to ${pkg} or correct the document`,
      );
    }
  }
  for (const match of body.matchAll(ROOT_SCRIPT)) {
    const script = match[1];
    if (PNPM_BUILTINS.has(script)) continue;
    if (!rootScripts.includes(script)) {
      fail(
        doc,
        `documents \`pnpm ${script}\` but the root package.json has no such script`,
        "add the script or document the --filter form instead",
      );
    }
  }
}

// --------------------------------------------------------------------------
// 5. Root CLAUDE.md is a pointer, never a second source of truth
// --------------------------------------------------------------------------

if (!exists("CLAUDE.md")) {
  fail(
    "CLAUDE.md",
    "root AGENTS.md has no Claude pointer",
    "symlink it: ln -s AGENTS.md CLAUDE.md",
  );
} else {
  const stats = lstatSync(join(ROOT, "CLAUDE.md"));
  if (stats.isSymbolicLink()) {
    const target = readlinkSync(join(ROOT, "CLAUDE.md"));
    if (target !== "AGENTS.md") {
      fail(
        "CLAUDE.md",
        `symlink points at "${target}" instead of AGENTS.md`,
        "re-link it: ln -sf AGENTS.md CLAUDE.md",
      );
    }
  } else {
    const body = read("CLAUDE.md").trim();
    if (body.length > 200) {
      fail(
        "CLAUDE.md",
        "is a regular file with independent content",
        "replace it with a symlink to AGENTS.md, or a one-line pointer",
      );
    } else if (!body.includes("AGENTS.md")) {
      fail("CLAUDE.md", "does not point at AGENTS.md", "make it a symlink to AGENTS.md");
    }
  }
}

// --------------------------------------------------------------------------
// 6. Root agent guide size budget
// --------------------------------------------------------------------------

// Guarded: a missing AGENTS.md is already reported by the required-document
// phase above. Calling statSync unconditionally threw ENOENT here and killed
// the run before any of the accumulated failures could be printed.
if (exists("AGENTS.md")) {
  const rootAgentsBytes = statSync(join(ROOT, "AGENTS.md")).size;
  if (rootAgentsBytes > ROOT_AGENTS_MAX_BYTES) {
    fail(
      "AGENTS.md",
      `is ${String(rootAgentsBytes)} bytes, over the ${String(ROOT_AGENTS_MAX_BYTES)}-byte instruction budget`,
      "move repository knowledge into CONTEXT.md or docs/",
    );
  }
}

// --------------------------------------------------------------------------
// 7. References to removed documents
// --------------------------------------------------------------------------

for (const file of scannedTextFiles) {
  const body = read(file);
  for (const removed of REMOVED_DOCS) {
    if (body.includes(removed)) {
      fail(
        file,
        `references the removed document ${removed}`,
        "link to docs/product.md, docs/architecture.md or the owning CONTEXT.md instead",
      );
    }
  }
}

// --------------------------------------------------------------------------
// 8. Documented API groups match the router
// --------------------------------------------------------------------------

/** The bullet list following a `<!-- docs:check=<name> -->` marker, as backticked identifiers. */
function markedList(doc: string, name: string): string[] | null {
  if (!exists(doc)) return null;
  const body = read(doc);
  const marker = `<!-- docs:check=${name} -->`;
  const start = body.indexOf(marker);
  if (start === -1) return null;
  const rest = body.slice(start + marker.length);
  const items: string[] = [];
  for (const line of rest.split("\n")) {
    const bullet = line.trim().match(/^[-*]\s+`([^`]+)`/);
    if (bullet) {
      items.push(bullet[1]);
      continue;
    }
    if (line.trim() === "") continue;
    if (items.length > 0) break;
  }
  return items;
}

const routerSource = read("packages/api/src/router.ts");
const routerBody = routerSource.match(/export const appRouter = \{([\s\S]*?)\n\};/);
if (!routerBody) {
  fail(
    "packages/api/src/router.ts",
    "could not locate the `export const appRouter = {` literal",
    "keep the router a plain object literal so the docs can be checked against it",
  );
} else {
  const groups = [...routerBody[1].matchAll(/^\s{2}(\w+):/gm)].map((m) => m[1]).sort();
  const documented = markedList("docs/architecture.md", "router-groups");
  if (documented === null) {
    fail(
      "docs/architecture.md",
      "has no <!-- docs:check=router-groups --> marker",
      "mark the router-group list so it can be checked against packages/api/src/router.ts",
    );
  } else {
    const sorted = [...documented].sort();
    if (sorted.join(",") !== groups.join(",")) {
      fail(
        "docs/architecture.md",
        `documented router groups [${sorted.join(", ")}] differ from packages/api/src/router.ts [${groups.join(", ")}]`,
        "update the marked list to match the router",
      );
    }
  }
}

// --------------------------------------------------------------------------
// 9. Documented VITE_* inputs match the browser's typed configuration contract
// --------------------------------------------------------------------------

const viteTypes = read("apps/web/src/vite-env.d.ts");
const viteInputs = [...viteTypes.matchAll(/^\s*readonly\s+(VITE_\w+)\??:/gm)]
  .map((m) => m[1])
  .sort();
const documentedInputs = markedList("docs/operations.md", "vite-build-inputs");
if (documentedInputs === null) {
  fail(
    "docs/operations.md",
    "has no <!-- docs:check=vite-build-inputs --> marker",
    "mark the public build input list so it can be checked against apps/web/src/vite-env.d.ts",
  );
} else {
  const sorted = [...documentedInputs].sort();
  if (sorted.join(",") !== viteInputs.join(",")) {
    fail(
      "docs/operations.md",
      `documented VITE_* build inputs [${sorted.join(", ")}] differ from apps/web/src/vite-env.d.ts [${viteInputs.join(", ")}]`,
      "update the marked list to match the browser's declared VITE_* inputs",
    );
  }
}

// --------------------------------------------------------------------------
// 10. No document tells an agent to hand-edit a generated file
// --------------------------------------------------------------------------

/** A mention of `path` that is not merely the prefix of a longer name. */
const pathMention = (path: string): RegExp =>
  new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`);

const EDIT_VERB = /\b(edit|modify|change|update|write to|regenerate by hand|hand-edit)\b/i;
const NEGATION = /\b(never|not|don't|do not|no|instead of|rather than|without)\b/i;

for (const doc of markdownFiles) {
  const lines = read(doc).split("\n");
  lines.forEach((line, index) => {
    for (const generated of GENERATED_PATHS) {
      // A path mention ends at a non-path character, so `drizzle-d1` never matches `drizzle`.
      if (!pathMention(generated).test(line)) continue;
      if (!EDIT_VERB.test(line)) continue;
      const beforeVerb = line.slice(0, line.search(EDIT_VERB));
      if (NEGATION.test(line)) continue;
      if (NEGATION.test(beforeVerb)) continue;
      fail(
        `${doc}:${String(index + 1)}`,
        `appears to instruct editing the generated file ${generated}`,
        "document the generator command instead",
      );
    }
  });
}

// --------------------------------------------------------------------------
// 11. Self-tests for the anchor logic
// --------------------------------------------------------------------------
//
// The anchor rules are the one part of this checker with enough logic to be
// wrong in a way the repository's own documents would not reveal — they only
// prove the cases they happen to contain. These run on every invocation
// (they are pure and take microseconds), so a regression fails CI here rather
// than by quietly accepting a dead link.

function selfTestFailures(): string[] {
  const problems: string[] = [];
  const check = <Value>(name: string, actual: Value, expected: Value): void => {
    if (actual !== expected)
      problems.push(`${name}: expected ${String(expected)}, got ${String(actual)}`);
  };

  const SAME_FILE = [
    "# Title",
    "## Generated files",
    "## HTTP route order and access gates",
    "```bash",
    "# not a heading — inside a fence",
    "```",
    "## Notes",
    "## Notes",
    "## Notes",
  ].join("\n");

  const OTHER_FILE = ["# Other", "## Router groups", "### Deep heading"].join("\n");

  const anchors = anchorsFromMarkdown(SAME_FILE);

  // Slugging: lowercase, spaces to hyphens, punctuation dropped.
  check("slug: spaces", anchors.has("generated-files"), true);
  check("slug: long heading", anchors.has("http-route-order-and-access-gates"), true);
  check("slug: punctuation dropped", slugify("Posts, replies, likes!"), "posts-replies-likes");
  check("slug: code span stripped", slugify(headingText("`docs:check` runs")), "docscheck-runs");

  // Fenced blocks are not headings. Asserted against the identical text
  // outside a fence, so this cannot pass merely because the slug is wrong.
  check("fence: bare heading counts", anchorsFromMarkdown("# Fenced").has("fenced"), true);
  check("fence: fenced heading ignored", anchorsFromMarkdown("```\n# Fenced\n```").size, 0);
  check("fence: tilde fence ignored", anchorsFromMarkdown("~~~\n# Fenced\n~~~").size, 0);

  // Duplicate headings take GitHub's -1/-2 suffixes.
  check("duplicate: first is bare", anchors.has("notes"), true);
  check("duplicate: second is -1", anchors.has("notes-1"), true);
  check("duplicate: third is -2", anchors.has("notes-2"), true);
  check("duplicate: no -3", anchors.has("notes-3"), false);

  const deps: LinkDeps = {
    fileExists: (rel: string): boolean => rel === "docs/other.md" || rel === "docs/diagram.svg",
    anchorsFor: (rel: string): Set<string> =>
      rel === "docs/other.md" ? anchorsFromMarkdown(OTHER_FILE) : anchorsFromMarkdown(SAME_FILE),
  };
  const problemFor = (target: string): LinkProblem | null =>
    linkProblem("docs/self.md", target, deps);

  // Same-file anchors.
  check("same-file valid", problemFor("#generated-files"), null);
  check("same-file invalid", problemFor("#no-such-heading") !== null, true);

  // Cross-file anchors.
  check("cross-file valid", problemFor("other.md#router-groups"), null);
  check("cross-file invalid", problemFor("other.md#nope") !== null, true);
  check("cross-file missing file", problemFor("missing.md#router-groups") !== null, true);

  // Percent-encoded fragments resolve to the same anchor.
  check("encoded fragment", problemFor("other.md#router%2Dgroups"), null);

  // Generated-path mentions end at a path boundary: `drizzle` is not `drizzle-d1`.
  check(
    "path: prefix is not a mention",
    pathMention("packages/db/drizzle").test("see packages/db/drizzle-d1/0001.sql"),
    false,
  );
  check(
    "path: directory is a mention",
    pathMention("packages/db/drizzle").test("see packages/db/drizzle/meta"),
    true,
  );
  check(
    "path: exact file is a mention",
    pathMention("packages/db/drizzle-d1").test("`packages/db/drizzle-d1`."),
    true,
  );

  // Untouched behaviour: external links and non-Markdown targets.
  check("external http", problemFor("https://example.com#anything"), null);
  check("external mailto", problemFor("mailto:a@b.c"), null);
  // A fragment on a non-Markdown target is not ours to validate: the file
  // exists, and the anchor is opaque, so this must stay silent.
  check("non-markdown fragment ignored", problemFor("diagram.svg#layer1"), null);

  return problems;
}

for (const problem of selfTestFailures()) {
  fail(
    SELF,
    `self-test failed — ${problem}`,
    "the anchor rules regressed; fix them before trusting this run",
  );
}

// --------------------------------------------------------------------------
// Report
// --------------------------------------------------------------------------

if (failures.length === 0) {
  console.log(`docs:check — ${String(markdownFiles.length)} Markdown files, no problems found.`);
  process.exit(0);
}

console.error(`docs:check — ${String(failures.length)} problem(s):\n`);
for (const { file, message, fix } of failures) {
  console.error(`  ${file}`);
  console.error(`    ${message}`);
  console.error(`    fix: ${fix}\n`);
}
process.exit(1);
