import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "vite";
import { expect, it } from "vitest";
import { signedOutChunksPlugin } from "../../signed-out-chunks-plugin";

it("refuses a build whose signed-out pages would download the signed-in shell", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mytuums-signed-out-chunks-"));
  const files = {
    "index.html": '<script type="module" src="/src/main.js"></script>',
    "src/main.js": `window.open = [
      () => import("./components/signed-in-shell.tsx"),
      () => import("./routes/games.index.tsx?tsr-split=component"),
      () => import("./routes/bookmarks.tsx?tsr-split=component"),
    ];`,
    "src/components/signed-in-shell.tsx":
      'import { avatar } from "../avatar"; export const shell = [avatar, "shell"];',
    "src/routes/games.index.tsx":
      'import { avatar } from "../avatar"; export const page = [avatar, "games"];',
    "src/routes/bookmarks.tsx":
      'import { shell } from "../components/signed-in-shell"; export const page = [shell];',
    "src/avatar.ts": 'export const avatar = "avatar";',
  };
  const bundle = (groups: { name: string; priority: number; test: RegExp }[]) =>
    build({
      configFile: false,
      root,
      logLevel: "silent",
      build: { write: false, rolldownOptions: { output: { codeSplitting: { groups } } } },
      plugins: [signedOutChunksPlugin()],
    });
  const signedIn = { name: "signed-in", priority: 1, test: /signed-in-shell/ };
  try {
    for (const [name, source] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await writeFile(path.join(root, name), source);
    }

    await expect(bundle([signedIn])).rejects.toThrow(
      /signed-in shell: \/games\. [^]*src\/avatar\.ts$/m,
    );
    await expect(
      bundle([signedIn, { name: "shared", priority: 2, test: /avatar/ }]),
    ).resolves.toBeDefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
