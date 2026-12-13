/**
 * Staging a source tree and collecting what a format produced.
 *
 * Every deb and rpm build starts the same way — copy the project, add the
 * prebuilt app or the vendor tree, then hand the directory to dpkg or rpmbuild
 * — and ends the same way: copy what it wrote into the output directory.
 */
import { cp, mkdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import { artifact, type Artifact } from "./core/artifact.ts";
import { isInside } from "./core/fs.ts";
import { run } from "./executor.ts";
import type { Job } from "./model.ts";
import { createPrebuiltBundle } from "./payload/prebuilt.ts";
import { toolchainPlan, vendorsSource } from "./plan.ts";
import { vendorCargo } from "./sources/cargo.ts";
import { fetchAll } from "./sources/fetch.ts";
import { generateSources } from "./sources/generate.ts";
import { materialize } from "./sources/materialize.ts";
import { assertSubmodulesClean, listProjectFiles } from "./sources/project.ts";
import { fetchPnpmStore } from "./sources/store.ts";

export interface RunOptions {
  keep?: boolean;
  cacheDir?: string;
}

async function stageProject(job: Job, source: string): Promise<void> {
  await mkdir(source, { recursive: true });
  // Stage exactly the files that belong to the project. Copying raw top-level
  // directories would sweep in git-ignored runtime state (`data/`, `target/`),
  // which must never enter a package or a source archive.
  const files = await listProjectFiles(job.projectRoot, ["out", "vendor"]);
  for (const file of files) {
    const from = join(job.projectRoot, file);
    const to = join(source, file);
    await mkdir(dirname(to), { recursive: true });
    await cp(from, to, { recursive: false });
  }
}

async function stagePrebuilt(job: Job, source: string): Promise<void> {
  if (job.prebuilt === undefined) throw new Error("release build requires --prebuilt");
  await createPrebuiltBundle(
    job.projectRoot,
    job.prebuilt,
    job.meta.name,
    join(source, "prebuilt")
  );
}

async function stageVendor(job: Job, source: string): Promise<void> {
  const cacheDir = resolve(job.projectRoot, "out/.cache/packaging");
  await mkdir(cacheDir, { recursive: true });
  const planned = await generateSources(job);
  const locked = await fetchAll(planned, { cacheDir });
  const vendorDir = join(source, "vendor");
  await materialize(locked, { cacheDir, vendorDir, arches: job.arches });
  // The store feeds the offline install, which follows the pnpm source: a
  // system or network pnpm installs from the registry and never reads it.
  if (toolchainPlan(job)?.pnpm.name === "vendor") {
    await fetchPnpmStore(job.projectRoot, join(vendorDir, "pnpm-store"), cacheDir, job.arches);
  }
  // Rust dependencies (including the git-pinned ones) must be on disk too.
  await vendorCargo(job.projectRoot, source, cacheDir);
}

/** Stage the project, plus whatever a release or a vendor build adds to it. */
export async function stageSource(job: Job, source: string): Promise<{ vendor: boolean }> {
  // A source package ships the submodule contents, so they have to match what
  // the parent tree records. A release build stages them but installs only the
  // prebuilt app, so a dirty plugin checkout there is not our business.
  if (job.mode === "source") await assertSubmodulesClean(job.projectRoot);
  await stageProject(job, source);
  if (job.mode === "release") await stagePrebuilt(job, source);
  const vendor = vendorsSource(job);
  if (vendor) await stageVendor(job, source);
  return { vendor };
}

/** Copy artifacts out and describe them, which every format does the same way. */
export async function collect(
  job: Job,
  files: string[],
  format: "deb" | "rpm",
  intent: "source" | "binary"
): Promise<Artifact[]> {
  const names = files.map((file) => basename(file));
  await mkdir(job.outDir, { recursive: true });
  await Promise.all(files.map((file, index) => cp(file, join(job.outDir, names[index]!))));
  return names.map((name) =>
    artifact(join(job.outDir, name), format, intent, intent === "binary" ? job.arch : undefined)
  );
}

/** Archive a staged source tree as `<top>.tar.gz`, optionally leaving one entry out. */
export async function createSourceArchive(
  sourceDir: string,
  dest: string,
  exclude?: string
): Promise<void> {
  const parent = resolve(sourceDir, "..");
  const top = basename(sourceDir);
  // Reproducible bytes matter: the same upstream tarball is uploaded once per
  // Ubuntu series, and Launchpad rejects a second copy whose checksum differs.
  await run(
    "tar",
    [
      "--sort=name",
      `--mtime=@${process.env.SOURCE_DATE_EPOCH ?? "0"}`,
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      // Without `-n`, gzip stamps the header with the current time.
      "--use-compress-program=gzip -9n",
      "-cf",
      dest,
      ...(exclude === undefined ? [] : [`--exclude=${top}/${exclude}`]),
      "-C",
      parent,
      top,
    ],
    parent
  );
}

/**
 * Archive a directory as `<top>.tar.gz` with stable ownership and timestamps.
 *
 * A source package is published, so the same tree has to produce the same
 * archive: `--sort`, `--mtime=@0` and numeric ownership keep the digest stable
 * across machines and checkouts.
 */
export async function createVendorArchive(vendorDir: string, archivePath: string): Promise<string> {
  const absolute = resolve(archivePath);
  const root = resolve(vendorDir);
  if (isInside(root, absolute)) {
    throw new Error(`vendor archive must not be inside the vendor tree: ${absolute}`);
  }
  await mkdir(dirname(absolute), { recursive: true });
  await run(
    "tar",
    [
      "--sort=name",
      "--mtime=@0",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "-czf",
      absolute,
      "-C",
      dirname(root),
      basename(root),
    ],
    dirname(root)
  );
  return absolute;
}
