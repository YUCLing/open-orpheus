import { join, normalize, resolve, sep } from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

/**
 * The file path of an asset imported through Vite's `?no-inline`.
 *
 * The query keeps the asset out of the bundle; it does not turn the import into
 * a path. With `base: ""` Vite emits `new URL("icon_256.png",
 * import.meta.url)`, whose `href` is a `file:` URL at runtime, so treating the
 * import as a relative path produced `<dir>/.file:/…` — a path that does not
 * exist. A root-relative URL is the other shape a bundler may emit, and names a
 * file next to the bundle.
 */
export function assetFilePath(asset: string, baseDir: string): string {
  if (asset.startsWith("file:")) return fileURLToPath(asset);
  if (asset.startsWith("/")) return resolve(baseDir, `.${asset}`);
  return resolve(baseDir, asset);
}

export function normalizePath(...paths: string[]): string {
  return normalize(
    join(...paths.map((path) => (os.platform() === "win32" ? path : path.replaceAll("\\", "/"))))
  );
}

export function sanitizeRelativePath(base: string, path: string): string | false {
  const resolvedBase = resolve(base);
  const normalizedPath = normalizePath(path);
  const resolvedPath = resolve(join(resolvedBase, normalizedPath));
  const baseWithSep = resolvedBase.endsWith(sep) ? resolvedBase : resolvedBase + sep;
  if (resolvedPath !== resolvedBase && !resolvedPath.startsWith(baseWithSep)) {
    return false;
  }
  return resolvedPath;
}
