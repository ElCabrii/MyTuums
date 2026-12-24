import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/** What `games:sync` prints when it refuses. The target is this machine, where nothing listens. */
function refusal(...flags: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", "tsx", "src/games-sync.ts", ...flags],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: { ...process.env, DATABASE_URL: "postgres://nobody@127.0.0.1:1/none" },
        timeout: 25_000,
      },
      (_error, _stdout, stderr) => resolve(stderr.trim()),
    );
  });
}

// The command used to reject the flags docs/operations.md gives for a hosted sync.
it("checks a hosted sync against the environment it names, and explains a wrong command line", async () => {
  const [hosted, withoutRemote] = await Promise.all([
    refusal("--remote", "--environment=preview"),
    refusal("--environment=preview"),
  ]);
  expect(hosted).toBe("The target does not point at the recorded preview host; refusing.");
  expect(withoutRemote).toMatch(/^Usage: .* \[--remote --environment=preview\|production\]$/);
}, 30_000);
