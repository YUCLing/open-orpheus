/**
 * The package dispatcher.
 *
 * Each format owns its own driver — `formats/deb.ts`, `formats/rpm.ts`,
 * `formats/appimage.ts`, `formats/flatpak.ts` — and this file only decides
 * which one runs.
 */
import { mkdir } from "node:fs/promises";

import type { PackageArch } from "./core/arch.ts";
import { cleanOutDir } from "./core/fs.ts";
import type { Artifact } from "./core/artifact.ts";
import { buildAppImage } from "./formats/appimage.ts";
import { buildDebPackage } from "./formats/deb.ts";
import { buildFlatpak } from "./formats/flatpak.ts";
import { buildRpmPackage } from "./formats/rpm.ts";
import { resolveJob, type Job } from "./model.ts";
import type { RunOptions } from "./staging.ts";

export type { RunOptions };

export async function runPackage(job: Job, options: RunOptions = {}): Promise<Artifact[]> {
  // The CLI prepares its output directory, but a Forge maker calls this
  // directly; the format writers assume it exists.
  await mkdir(job.outDir, { recursive: true });
  switch (job.format) {
    case "deb":
      return buildDebPackage(job, options);
    case "rpm":
      return buildRpmPackage(job, options);
    case "appimage":
      return buildAppImage(job, options);
    case "flatpak":
      return buildFlatpak(job, options);
    default:
      // Unreachable through the types; a `--format` the CLI cannot name would
      // otherwise fail as "artifacts is not iterable".
      throw new Error(`unknown format: ${String((job as { format: unknown }).format)}`);
  }
}

/** Shared by the Forge makers. */
export async function runRelease(options: {
  format: "deb" | "rpm" | "appimage" | "flatpak";
  arch: PackageArch;
  prebuilt: string;
  outDir: string;
  keep?: boolean;
}): Promise<string[]> {
  const job = await resolveJob({
    format: options.format,
    intent: "binary",
    mode: "release",
    arch: options.arch,
    prebuilt: options.prebuilt,
    outDir: options.outDir,
  });
  // Forge calls this directly, so a re-run has to start from an empty directory
  // the way the CLI does: an older package left beside the new one would be
  // picked up as if it belonged to this build.
  await cleanOutDir(job.outDir);
  const artifacts = await runPackage(job, { keep: options.keep });
  return artifacts.map((a) => a.path);
}
