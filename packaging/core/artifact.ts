import { join } from "node:path";

import type { Format, Intent } from "../config.ts";
import type { PackageArch } from "./arch.ts";

/** One file produced by a package job. */
export interface Artifact {
  path: string;
  format: Format;
  intent: Intent;
  arch?: PackageArch;
}

export function artifact(
  path: string,
  format: Format,
  intent: Intent,
  arch?: PackageArch
): Artifact {
  return { path, format, intent, arch };
}

/** The directory each format writes under Forge's make directory. */
const ARTIFACT_DIR: Record<Format, string> = {
  deb: "deb",
  rpm: "rpm",
  appimage: "AppImage",
  flatpak: "flatpak",
};

/** Where one format writes its artifacts; the CLI and the makers share this. */
export function artifactDir(makeDir: string, format: Format, arch: PackageArch): string {
  return join(makeDir, ARTIFACT_DIR[format], arch);
}
