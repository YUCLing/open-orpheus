import { createHash } from "node:crypto";
import { posix } from "node:path";

import type { PackageArch } from "../core/arch.ts";

/**
 * Parse an Electron `SHASUMS256.txt`.
 *
 * Electron writes `hash *file` (the binary-mode marker) where Node writes
 * `hash  file`, so the marker has to come off before the name is usable.
 */
export function parseElectronDigests(text: string): Map<string, string> {
  const digests = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (match !== null) digests.set(match[2]!.trim(), match[1]!.toLowerCase());
  }
  return digests;
}

/** The published Electron runtime for one architecture. */
export function electronArchive(version: string, arch: PackageArch): string {
  return `electron-v${version}-linux-${arch === "amd64" ? "x64" : "arm64"}.zip`;
}

/**
 * `@electron/get`'s cache directory for a release: the SHA-256 of the download
 * URL with the file name removed.
 *
 * `flatpak-node-generator` writes this layout for a Flathub build, and a source
 * package stages the same one under `$XDG_CACHE_HOME/electron`, so the install
 * script and Forge resolve the runtime from one copy.
 */
export function electronCacheDir(version: string): string {
  const url = new URL(
    `https://github.com/electron/electron/releases/download/v${version}/${electronArchive(version, "amd64")}`
  );
  url.hash = "";
  url.search = "";
  url.pathname = posix.dirname(url.pathname);
  return createHash("sha256").update(url.toString()).digest("hex");
}
