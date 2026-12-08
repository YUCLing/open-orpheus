import { mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Move a finished cache directory into place.
 *
 * Caches are keyed by a lockfile digest and never replaced, so the only
 * collision here is a concurrent build that fetched the same digest first — its
 * copy is as good as ours.
 */
export async function publishCache(temporary: string, cached: string): Promise<void> {
  await mkdir(dirname(cached), { recursive: true });
  try {
    await rename(temporary, cached);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
    await rm(temporary, { recursive: true, force: true });
  }
}
