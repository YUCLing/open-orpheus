import { execFile as execFileCb } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { sha256 } from "../core/hash.ts";
import { publishCache } from "./cache.ts";
import { linkTree } from "./link.ts";

const execFile = promisify(execFileCb);

/** Names the lockfile a cached store was filled from. */
const STAMP = ".lockfile.sha256";

/**
 * Populate the pnpm store a source package carries, so the network-less build
 * resolves every dependency from disk.
 *
 * `pnpm fetch` installs nothing: it only fills the store, which is exactly the
 * artifact an offline deb-src/SRPM build needs. Populating it takes ~15 minutes
 * cold, so the result is cached under `cacheDir`.
 *
 * The cache is keyed by the lockfile digest and never replaced: a lockfile that
 * gained a dependency lands in a new directory, and a build linking a store that
 * a concurrent run is reading is never racing a removal. The fill goes to a
 * temporary directory, so an interrupted fetch never looks complete.
 */
export async function fetchPnpmStore(
  projectRoot: string,
  storeDir: string,
  cacheDir: string
): Promise<string> {
  const lock = sha256(await readFile(join(projectRoot, "pnpm-lock.yaml")));
  const cached = join(cacheDir, "pnpm-store", lock);
  const populated = await stat(join(cached, STAMP)).then(
    () => true,
    () => false
  );
  if (!populated) {
    const temporary = join(cacheDir, "tmp", `pnpm-store-${lock}-${process.pid}`);
    await rm(temporary, { recursive: true, force: true });
    await mkdir(temporary, { recursive: true });
    await execFile("pnpm", ["fetch", "--store-dir", temporary, "--frozen-lockfile"], {
      cwd: projectRoot,
      maxBuffer: 64 * 1024 * 1024,
    });
    await writeFile(join(temporary, STAMP), `${lock}\n`);
    await publishCache(temporary, cached);
  }
  await linkTree(cached, storeDir, [STAMP]);
  return storeDir;
}
