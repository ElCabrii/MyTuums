/**
 * CI's push runs ask here whether a pull request already tested these exact
 * files. `tested=true` skips the suites; anything else, including any error,
 * runs them all. The deploy command checks the same proof again for itself.
 * Argument: the workflow's deployment target.
 */
import { appendFileSync } from "node:fs";
import { z } from "zod";
import {
  githubHeaders,
  repositoryReader,
  requireDeploymentBranch,
  requireTestedTree,
} from "./preview-deploy-checks.js";

const env = z
  .object({
    GITHUB_SHA: z.string().regex(/^[a-f0-9]{40}$/),
    GITHUB_REF_NAME: z.string(),
    GITHUB_OUTPUT: z.string(),
    GITHUB_TOKEN: z.string(),
  })
  .parse(process.env);

const target = z.enum(["preview", "production"]).parse(process.argv[2]);

try {
  requireDeploymentBranch(target, env.GITHUB_REF_NAME);
  const pull = await requireTestedTree(
    env.GITHUB_SHA,
    env.GITHUB_REF_NAME,
    target,
    repositoryReader(githubHeaders(env.GITHUB_TOKEN)),
  );
  appendFileSync(env.GITHUB_OUTPUT, "tested=true\n");
  console.log(
    `::notice::Same files as pull request #${pull}, which passed. The suites are skipped.`,
  );
} catch (error) {
  console.log(
    `::notice::Running every suite: ${error instanceof Error ? error.message : "unreadable."}`,
  );
}
