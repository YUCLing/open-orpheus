import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Artifact } from "../core/artifact.ts";
import { createWorkdir, run } from "../executor.ts";
import type { Job } from "../model.ts";
import { renderRpmSpec } from "../render/rpm.ts";
import {
  collect,
  createSourceArchive,
  createVendorArchive,
  stageSource,
  type RunOptions,
} from "../staging.ts";

/**
 * Write the spec into a private rpmbuild tree.
 *
 * That tree has to stay outside the source directory: the source tarball is
 * written into SOURCES, and writing it inside the directory being archived
 * makes tar fail with "file changed as we read it".
 */
async function writeSpec(job: Job, workPath: string): Promise<{ spec: string; topdir: string }> {
  const topdir = join(workPath, "rpmbuild");
  await mkdir(join(topdir, "SOURCES"), { recursive: true });
  await mkdir(join(topdir, "SPECS"), { recursive: true });
  const spec = join(topdir, "SPECS", `${job.meta.name}.spec`);
  await writeFile(spec, await renderRpmSpec(job));
  return { spec, topdir };
}

/** Every `.rpm` under the build root: SRPMS holds them flat, RPMS nests them. */
async function findPackages(root: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(root)) {
    const full = join(root, entry);
    if ((await stat(full)).isFile()) {
      if (entry.endsWith(".rpm")) found.push(full);
      continue;
    }
    for (const file of await readdir(full)) {
      if (file.endsWith(".rpm")) found.push(join(full, file));
    }
  }
  return found;
}

export async function buildRpmPackage(job: Job, options: RunOptions = {}): Promise<Artifact[]> {
  const work = await createWorkdir(job, options.keep ?? false);
  try {
    const source = join(work.path, `${job.meta.name}-${job.meta.version}`);
    const { vendor } = await stageSource(job, source);
    const { spec, topdir } = await writeSpec(job, work.path);
    if (vendor) {
      await createVendorArchive(
        join(source, "vendor"),
        join(topdir, "SOURCES", `${job.meta.name}-${job.meta.version}-vendor.tar.gz`)
      );
    }
    // The vendor tree ships as Source1; including it here too would duplicate
    // ~500 MB in every SRPM.
    await createSourceArchive(
      source,
      join(topdir, "SOURCES", `${job.meta.name}-${job.meta.version}.tar.gz`),
      vendor ? "vendor" : undefined
    );
    await run(
      "rpmbuild",
      ["--define", `_topdir ${topdir}`, job.mode === "source" ? "-bs" : "-bb", spec],
      work.path
    );
    const root = join(topdir, job.mode === "source" ? "SRPMS" : "RPMS");
    // The `finally` below removes the workdir, and a bare `return collect(…)`
    // would let it run before those copies finish. Await them first.
    const artifacts = await collect(
      job,
      await findPackages(root),
      "rpm",
      job.mode === "source" ? "source" : "binary"
    );
    return artifacts;
  } finally {
    await work.cleanup();
  }
}
