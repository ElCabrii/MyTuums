import type { Plugin } from "vite";
import { isSignedOutPath } from "@my-tuums/api/constants";

const SHELL_MODULE = /\/src\/components\/signed-in-shell\.tsx$/;

/**
 * The signed-out page whose code this module is, as TanStack Router splits it
 * out of the route file: `games.$slug` is `/games/$slug`, `games.index` `/games`.
 */
function signedOutPageOf(id: string): string[] {
  const name = /\/src\/routes\/([^/?]+)\.tsx\?tsr-split=/.exec(id)?.[1];
  if (!name) return [];
  return [`/${name.replace(/\.?index$/, "").replaceAll(".", "/")}`].filter(isSignedOutPath);
}

/**
 * Fails the build when a page open to signed-out visitors would download the
 * signed-in shell. The bundler puts what the two have in common in the shell's
 * chunk, so one import is enough, and nothing on the page shows the extra weight.
 */
export function signedOutChunksPlugin(): Plugin {
  return {
    name: "mytuums-signed-out-chunks",
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter((entry) => entry.type === "chunk");
      const shell = chunks.find(({ moduleIds }) => moduleIds.some((id) => SHELL_MODULE.test(id)));
      const pages = chunks.flatMap((chunk) =>
        chunk.moduleIds.flatMap(signedOutPageOf).map((path) => ({ path, chunk })),
      );
      if (!shell || pages.length === 0) {
        this.error("Found no signed-in shell or no signed-out page: this check no longer works.");
      }

      const leaks = new Set<string>();
      const shared = new Set<string>();
      for (const { path, chunk } of pages) {
        // A Set also visits what is added while it is walked.
        const files = new Set([chunk.fileName]);
        for (const file of files) {
          const entry = bundle[file];
          if (entry?.type === "chunk") for (const next of entry.imports) files.add(next);
        }
        if (!files.delete(shell.fileName)) continue;
        leaks.add(path);
        for (const { moduleIds } of chunks.filter(({ fileName }) => files.has(fileName))) {
          for (const id of moduleIds) {
            for (const imported of this.getModuleInfo(id)?.importedIds ?? []) {
              if (shell.moduleIds.includes(imported)) shared.add(imported);
            }
          }
        }
      }
      if (leaks.size > 0) {
        this.error(
          `Signed-out pages would download the signed-in shell: ${[...leaks].join(", ")}. ` +
            'Import it on demand, or move what they share to the "shared" chunk in vite.config.ts:\n' +
            ([...shared].join("\n") || "a translated message"),
        );
      }
    },
  };
}
