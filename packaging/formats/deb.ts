import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { type Artifact } from "../core/artifact.ts";
import { createWorkdir, run } from "../executor.ts";
import type { Job } from "../model.ts";
import { renderDeb, retagRevision, retargetChangelog } from "../render/deb.ts";
import { collect, createSourceArchive, stageSource, type RunOptions } from "../staging.ts";

/**
 * `dpkg-buildpackage` arguments for one job.
 *
 * A binary package stages a prebuilt tree and compiles nothing, so it skips the
 * build-dependency check — a machine without `build-essential` can still produce
 * the `.deb`. A source package keeps the check: its `Build-Depends` is the
 * contract its consumers have to satisfy.
 */
export function dpkgBuildArgs(job: Job): string[] {
  if (job.mode !== "source") return ["-b", "-us", "-uc", "-d"];
  // `-k` signs both the `.dsc` and the `.changes`; `-us`/`-uc` would suppress it.
  return job.sign === undefined ? ["-S", "-sa", "-us", "-uc"] : ["-S", "-sa", `-k${job.sign}`];
}

/**
 * Files a signed source package is made of.
 *
 * The `.changes` and `.buildinfo` are part of the upload — without them there is
 * nothing for `dput` to send — while the archive used as an input is not.
 */
export function sourceFiles(listing: string[]): string[] {
  return listing.filter(
    (file) =>
      /\.(dsc|orig\.tar\.gz|debian\.tar\.(gz|xz)|changes|buildinfo)$/.test(file) &&
      !file.endsWith(".orig.base.tar.gz")
  );
}

/** Write `debian/` into the staged tree and make `rules` executable. */
async function writeMetadata(job: Job, source: string): Promise<void> {
  const dir = join(source, "debian");
  await mkdir(dir, { recursive: true });
  const files = await renderDeb(job);
  for (const [path, content] of Object.entries(files)) {
    const dest = join(dir, path);
    await mkdir(resolve(dest, ".."), { recursive: true });
    // debian/rules must be executable or dpkg-source has to repair it.
    await writeFile(dest, content, { mode: path === "rules" ? 0o755 : 0o644 });
  }
  const template = join(job.projectRoot, "packaging/templates/changelogs/debian");
  const changelog = join(dir, "changelog");
  await cp(template, changelog);
  // A PPA only accepts a supported series; the template targets Debian.
  if (job.series !== undefined || job.revision !== undefined) {
    let text = await readFile(changelog, "utf-8");
    if (job.revision !== undefined) text = retagRevision(text, job.revision);
    if (job.series !== undefined) text = retargetChangelog(text, job.series);
    await writeFile(changelog, text);
  }
}

export async function buildDebPackage(job: Job, options: RunOptions = {}): Promise<Artifact[]> {
  const work = await createWorkdir(job, options.keep ?? false);
  try {
    const source = join(work.path, `${job.meta.name}-${job.meta.version}`);
    await stageSource(job, source);
    await writeMetadata(job, source);

    const parent = work.path;
    if (job.mode === "source") {
      const orig = join(work.path, `${job.meta.name}_${job.meta.version}.orig.tar.gz`);
      await createSourceArchive(source, orig, "debian");
      await run("dpkg-buildpackage", dpkgBuildArgs(job), source);
      const files = sourceFiles(await readdir(parent)).map((f) => join(parent, f));
      // The `finally` below removes the workdir, and a bare `return collect(…)`
      // would let it run before those copies finish. Await them first.
      const artifacts = await collect(job, files, "deb", "source");
      return artifacts;
    }

    await run("dpkg-buildpackage", dpkgBuildArgs(job), source);
    const debs = (await readdir(parent)).filter((f) => f.endsWith(".deb"));
    if (debs.length === 0) throw new Error("dpkg-buildpackage produced no .deb");
    const artifacts = await collect(
      job,
      debs.map((deb) => join(parent, deb)),
      "deb",
      "binary"
    );
    return artifacts;
  } finally {
    await work.cleanup();
  }
}
