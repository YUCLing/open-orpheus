import { dirname, isAbsolute, relative, resolve } from "node:path";
import { mkdir, rm, symlink } from "node:fs/promises";

/**
 * Create a symlink at `to` that points to `from`.
 *
 * Both arguments may be relative (resolved against the current working
 * directory) or absolute. The link target is computed relative to the link's
 * parent directory, so the resulting link is relocatable.
 */
export async function createSymlink(from: string, to: string) {
  const linkPath = resolve(to);
  const linkTarget = relative(dirname(linkPath), resolve(from));

  await mkdir(dirname(linkPath), { recursive: true });
  // Remove any existing entry first so re-runs are idempotent.
  await rm(linkPath, { force: true });
  await symlink(linkTarget, linkPath);
}

/**
 * Empty `dir` so a build starts from a clean slate. Pass `clean: false` to
 * keep the artifacts of previous runs.
 */
export async function cleanOutDir(dir: string, clean = true): Promise<void> {
  if (clean) await rm(dir, { recursive: true, force: true });
}

/**
 * Whether `path` resolves to `root` or somewhere below it.
 *
 * Every archive unpacker and script writer here has to answer this before it
 * touches the filesystem; answering it in one place is what keeps a `..` in a
 * manifest from escaping the tree it is unpacked into.
 */
export function isInside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Whether an output directory may be emptied before writing.
 *
 * These directories hold generated artifacts only, so cleaning is the default:
 * a stale manifest, tarball, or package from an earlier run is worse than a
 * missing one. Two exceptions keep it from being destructive:
 *
 * - `--out` may point anywhere, so a directory outside the project's `out/`
 *   tree is only emptied on an explicit `--clean`;
 * - `out/` itself holds the source cache and the packaged app, and the checkout
 *   is never an output directory: neither is emptied, not even for `--clean`.
 */
export function shouldCleanOutDir(flags: string[], dir: string, projectRoot: string): boolean {
  if (flags.includes("--no-clean")) return false;
  const outRoot = resolve(projectRoot, "out");
  const target = resolve(dir);
  if (target === outRoot || target === resolve(projectRoot)) return false;
  if (flags.includes("--clean")) return true;
  return isInside(outRoot, target);
}
