import { cp } from "node:fs/promises";
import { join, resolve } from "node:path";

import { packagingConfig } from "../config.ts";
import { artifact, type Artifact } from "../core/artifact.ts";
import { toLinuxArch, type PackageArch } from "../core/arch.ts";
import { createWorkdir, run } from "../executor.ts";
import type { Job } from "../model.ts";
import { createDirectoryTarball } from "../payload/bundle.ts";
import { createInstallScaffold } from "../payload/scaffold.ts";
import { FLATPAK_BRANCH, flatpakManifest, writeManifest } from "../render/flatpak.ts";
import { flatpakBundleCommands } from "../render/sequence.ts";

/** The bundle file name, which must match the ref the build exports. */
export function flatpakBundleName(appId: string, arch: PackageArch): string {
  return `${appId}_${FLATPAK_BRANCH}_${toLinuxArch(arch)}.flatpak`;
}

/** The manifest for a binary release: the app tree arrives premade. */
export function bundleManifest(job: Job) {
  const appId = job.meta.appId ?? job.meta.name;
  return flatpakManifest(
    job,
    {
      name: job.meta.name,
      buildsystem: "simple",
      // The payload arrives as two archives: the generated install scaffold and
      // the app tree Forge packaged. The install phase still comes from the
      // step layer, so `/app` is laid out the same way a Flathub build does.
      "build-commands": flatpakBundleCommands(job, {
        root: "scaffold/.",
        app: "app/.",
        metainfo: `${appId}.metainfo.xml`,
      }),
      sources: [{ type: "archive", path: `${job.meta.name}.tar.gz` }],
    },
    { branch: FLATPAK_BRANCH }
  );
}

export async function buildFlatpak(
  job: Job,
  options: { keep?: boolean } = {}
): Promise<Artifact[]> {
  const work = await createWorkdir(job, options.keep ?? false);
  try {
    if (job.prebuilt === undefined) throw new Error("Flatpak release requires a prebuilt app");
    const appId = job.meta.appId ?? job.meta.name;
    const payload = join(work.path, "payload");
    await createInstallScaffold({
      outDir: join(payload, "scaffold"),
      name: job.meta.name,
      desktopName: appId,
      iconAppName: appId,
      appPath: `/lib/${job.meta.name}`,
      iconsPath: "/share/icons/hicolor",
      desktopPath: "/share/applications",
      symlinkPath: `/bin/${job.meta.name}`,
      withZypakWrapper: true,
    });
    await cp(job.prebuilt, join(payload, "app"), { recursive: true });
    const metainfo = packagingConfig.flatpak.metainfo;
    await cp(resolve(job.projectRoot, metainfo), join(payload, `${appId}.metainfo.xml`));
    const bundle = join(work.path, `${job.meta.name}.tar.gz`);
    await createDirectoryTarball(payload, bundle);

    const manifestPath = join(work.path, `${appId}.yaml`);
    await writeManifest(manifestPath, bundleManifest(job));

    const repo = join(work.path, "repo");
    const build = join(work.path, "build");
    await run(
      "flatpak-builder",
      [
        "--force-clean",
        // rofiles-fuse needs /dev/fuse, which containers commonly lack; the
        // build is otherwise identical without it.
        "--disable-rofiles-fuse",
        `--state-dir=${join(work.path, ".state")}`,
        `--repo=${repo}`,
        build,
        manifestPath,
      ],
      job.projectRoot
    );
    const out = join(job.outDir, flatpakBundleName(appId, job.arch ?? "amd64"));
    await run("flatpak", ["build-bundle", repo, out, appId, FLATPAK_BRANCH], job.projectRoot);
    return [artifact(out, "flatpak", "binary", job.arch)];
  } finally {
    await work.cleanup();
  }
}
