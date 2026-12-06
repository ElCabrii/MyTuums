import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { ObjectStorageMaintenance } from "../object-storage.js";

/**
 * A filesystem stand-in for the media bucket, used only by the local Postgres
 * maintenance commands until the S3/R2 adapter lands with the switch. Keys are
 * the same object keys the bucket holds, rooted under one directory.
 */
export function createDirectoryStorage(root: string): ObjectStorageMaintenance {
  const absolute = resolve(root);
  const pathFor = (key: string) => {
    if (key.length === 0 || key.startsWith("/") || key.split("/").includes(".."))
      throw new Error("Unsafe media key.");
    const path = resolve(absolute, key);
    if (path !== absolute && !path.startsWith(`${absolute}${sep}`))
      throw new Error("Unsafe media key.");
    return path;
  };

  async function walk(directory: string, prefix: string): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return [];
    }
    const keys: string[] = [];
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const key = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) keys.push(...(await walk(path, key)));
      else if (entry.isFile()) keys.push(key);
    }
    return keys;
  }

  return {
    async put(key, body) {
      const path = pathFor(key);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, body);
    },
    async remove(key) {
      await rm(pathFor(key), { force: true });
    },
    async head(key) {
      try {
        return (await stat(pathFor(key))).isFile()
          ? { contentType: "application/octet-stream" }
          : null;
      } catch {
        return null;
      }
    },
    async get(key) {
      try {
        return {
          bytes: new Uint8Array(await readFile(pathFor(key))),
          contentType: "application/octet-stream",
        };
      } catch {
        return null;
      }
    },
    async listByPrefix(prefix) {
      return (await walk(absolute, "")).filter((key) => key.startsWith(prefix));
    },
    async removeMany(keys) {
      for (const key of keys) await rm(pathFor(key), { force: true });
      return keys.length;
    },
    async removeByPrefix(prefix) {
      const keys = (await walk(absolute, "")).filter((key) => key.startsWith(prefix));
      for (const key of keys) await rm(pathFor(key), { force: true });
      return keys.length;
    },
  };
}
