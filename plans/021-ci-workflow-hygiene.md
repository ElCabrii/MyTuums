# Plan 021: Move CI actions to their Node 24 majors and tighten the agent workflow trigger

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report — do
> not improvise.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- .github`
> Any change under `.github` is a STOP condition until compared with "Current state".

## Status

- **Priority**: P3 · **Effort**: S · **Risk**: LOW · **Depends on**: none · **Category**: deps + security
- **Findings**: F33, F29 in `plans/README.md` · **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

- **F33**: GitHub removed Node 20 from Actions runners on 2026-09-23. `actions/checkout`,
  `actions/cache` and `actions/upload-artifact` are still pinned to their Node 20 `v4` majors in
  `.github/workflows/ci.yml:31`, `:48`, `:59`, `:69`, `:81`, `:104` and
  `.github/workflows/ci-fast.yml:26`, `:48`; they run today only under the forced Node 24 runtime.
  `.github/workflows/opencode.yml:26` already pins `actions/checkout` at
  `d23441a48e516b6c34aea4fa41551a30e30af803 # v6.1.0`.
- **F29**: `.github/workflows/opencode.yml:12-13` starts the comment-triggered agent when a
  collaborator comment merely _contains_ `/oc` or `/opencode` (a media type such as
  `application/octet-stream`, a path or a URL is enough), and the workflow has no `concurrency`
  group, so accidental and overlapping runs spend the provider credential.

## Current state

- Read the three workflow files and `.github/CONTEXT.md` (its invariants: every action pinned to a
  full commit SHA with the version kept as a comment; checkout uses `persist-credentials: false`;
  CI needs only `contents: read` and `checks: read`).

## Steps

1. **Resolve pins**: for `actions/cache` and `actions/upload-artifact`, list tags with
   `git ls-remote --tags https://github.com/actions/cache` (and `.../upload-artifact`), pick the
   newest release of the first major whose `action.yml` declares `using: node24` (fetch it with
   `git clone --depth 1 --branch <tag> https://github.com/actions/<name> <scratch dir>` in a new
   empty directory under the scratchpad, read `action.yml`, delete the clone), and record the
   tag's commit SHA (peel annotated tags: the `^{}` entry). Use the existing v6.1.0 SHA for
   `actions/checkout`. **Verify**: for each pin, the `using:` line you read says `node24`.
2. **Apply** the new SHAs with their version comments in `ci.yml` and `ci-fast.yml`; check each
   action's release notes for renamed or removed inputs used here (`cache`: `path`, `key`;
   `upload-artifact`: `name`, `path`, `retention-days`, `if`), and keep inputs unchanged unless an
   input was renamed. **Verify**: `git grep -n "actions/.*@" -- .github/workflows` shows no `# v4`.
3. **Trigger**: in `opencode.yml`, replace the two `contains(...)` checks with a leading-token
   match: `startsWith(github.event.comment.body, '/oc ') || github.event.comment.body == '/oc' ||
startsWith(github.event.comment.body, '/opencode ') || github.event.comment.body == '/opencode'`
   (keep the author-association gate), and add
   `concurrency: { group: opencode-${{ github.event.issue.number || github.event.pull_request.number }}, cancel-in-progress: false }`
   at job level. Record in `.github/CONTEXT.md` (the opencode bullet) the exact trigger, the
   concurrency rule, and that its write authority comes from the action's GitHub App token (OIDC
   `id-token: write`), not from the read-only `permissions:` block.
4. **Validate YAML**: `python3 -c "import yaml,sys; [yaml.safe_load(open(f)) for f in sys.argv[1:]]" .github/workflows/*.yml`
   → no exception (use any available YAML parser; `yamllint -c .yamllint .github/workflows` if
   `yamllint` is installed).

## Scope

**In scope**: `.github/workflows/ci.yml`, `.github/workflows/ci-fast.yml`,
`.github/workflows/opencode.yml`, `.github/CONTEXT.md`.

**Out of scope**: `pnpm/setup` (already current), the deploy jobs' logic, the agent's model or
provider configuration, branch protection.

## Done criteria

- [ ] Every action reference is a full SHA with a version comment; no `# v4` remains
- [ ] YAML parses; `pnpm docs:check` and `pnpm format:check` pass
- [ ] No files outside scope changed

## STOP conditions

- No `node24` major exists for `actions/cache` or `actions/upload-artifact`: leave that action as is
  and report.
- A new major removed an input these workflows use with no documented replacement.
